import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  WsException,
} from '@nestjs/websockets';
import { OnApplicationShutdown, UseGuards, Logger, UsePipes, ValidationPipe } from '@nestjs/common';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { WsJwtGuard } from 'src/auth/guards';
import { PrismaService } from 'src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { type AuthenticatedSocket, JwtPayload } from 'src/auth/interfaces';
import { JoinOrgDto, JoinTeamDto, JoinProjectDto } from './dtos';
import type { TaskEntity } from 'src/tasks/entities';
import type { Comment } from '@prisma/client';
import { TeamMemberEntity } from 'src/teams/entities';
import { ProjectMemberEntity } from 'src/projects/entities';
import { TokensService } from 'src/auth/tokens.service';
import { RedisService } from 'src/redis/redis.service';

@WebSocketGateway({
  cors: { origin: process.env.FRONTEND_URL || 'http://localhost:3000', credentials: true },
})
@UseGuards(WsJwtGuard)
export class RealtimeGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnApplicationShutdown
{
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(RealtimeGateway.name);
  private readonly adapterClients: Redis[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly tokensService: TokensService,
    private readonly redis: RedisService,
  ) {}

  afterInit(server: Server) {
    this.adapterClients.push(this.redis.getClient().duplicate());
    this.adapterClients.push(this.redis.getClient().duplicate());
    for (const client of this.adapterClients) {
      client.on('error', (error) =>
        this.logger.error(`Socket.IO Redis adapter connection error: ${error.message}`),
      );
    }
    server.adapter(createAdapter(this.adapterClients[0], this.adapterClients[1]));

    server.use((socket: AuthenticatedSocket, next) => {
      void this.authenticateSocket(socket, next);
    });
    this.logger.log('Realtime gateway initialized');
  }

  async onApplicationShutdown() {
    const clients = this.adapterClients.splice(0);
    await Promise.all(clients.map((client) => client.quit()));
  }

  async handleConnection(client: AuthenticatedSocket) {
    await client.join(`user:${client.data.user.sub}`);

    client.on('disconnecting', () => {
      const userId = client.data.user.sub;
      for (const room of client.rooms) {
        if (room.startsWith('project:')) {
          client.to(room).emit('user:left', { userId });
        }
      }
    });

    this.logger.log(`Client connected: ${client.id}`);
  }

  handleDisconnect(client: AuthenticatedSocket) {
    this.logger.log(`Client disconnected: ${client.id}`);
  }

  // room joins
  @SubscribeMessage('join:org')
  @UsePipes(new ValidationPipe())
  async handleJoinOrg(client: AuthenticatedSocket, data: JoinOrgDto) {
    await this.assertOrgMembership(client.data.user.sub, data.orgId);
    await client.join(`org:${data.orgId}`);
    client.emit('joined', { scope: 'org', orgId: data.orgId });
  }

  @SubscribeMessage('leave:org')
  @UsePipes(new ValidationPipe())
  async handleLeaveOrg(client: AuthenticatedSocket, data: JoinOrgDto) {
    const room = `org:${data.orgId}`;
    const left = client.rooms.has(room);
    if (left) {
      await client.leave(room);
    }
    client.emit('left', { scope: 'org', orgId: data.orgId, left });
  }

  @SubscribeMessage('join:team')
  @UsePipes(new ValidationPipe())
  async handleJoinTeam(client: AuthenticatedSocket, data: JoinTeamDto) {
    await this.assertTeamMembership(client.data.user.sub, data.teamId);
    await client.join(`team:${data.teamId}`);
    client.emit('joined', { scope: 'team', teamId: data.teamId });
  }

  @SubscribeMessage('leave:team')
  @UsePipes(new ValidationPipe())
  async handleLeaveTeam(client: AuthenticatedSocket, data: JoinTeamDto) {
    const room = `team:${data.teamId}`;
    const left = client.rooms.has(room);
    if (left) {
      await client.leave(room);
    }
    client.emit('left', { scope: 'team', teamId: data.teamId, left });
  }

  @SubscribeMessage('join:project')
  @UsePipes(new ValidationPipe())
  async handleJoinProject(client: AuthenticatedSocket, data: JoinProjectDto) {
    await this.assertProjectMembership(client.data.user.sub, data.projectId);
    const room = `project:${data.projectId}`;
    await client.join(room);

    client.to(room).emit('user:joined', {
      userId: client.data.user.sub,
    });
    client.emit('joined', { scope: 'project', projectId: data.projectId });
  }

  @SubscribeMessage('leave:project')
  @UsePipes(new ValidationPipe())
  async handleLeaveProject(client: AuthenticatedSocket, data: JoinProjectDto) {
    const room = `project:${data.projectId}`;
    const left = client.rooms.has(room);
    if (left) {
      await client.leave(room);
      client.to(room).emit('user:left', {
        userId: client.data.user.sub,
      });
    }
    client.emit('left', { scope: 'project', projectId: data.projectId, left });
  }

  // emit methods
  emitTaskCreated(projectId: string, task: TaskEntity) {
    this.server.to(`project:${projectId}`).emit('task:created', task);
  }
  emitTaskUpdated(projectId: string, task: TaskEntity) {
    this.server.to(`project:${projectId}`).emit('task:updated', task);
  }
  emitTaskDeleted(projectId: string, taskId: string) {
    this.server.to(`project:${projectId}`).emit('task:deleted', { taskId });
  }
  emitCommentAdded(projectId: string, comment: Comment) {
    this.server.to(`project:${projectId}`).emit('comment:added', comment);
  }

  emitProjectCreated(teamId: string, project: unknown) {
    this.server.to(`team:${teamId}`).emit('project:created', project);
  }
  emitProjectUpdated(projectId: string, project: unknown) {
    this.server.to(`project:${projectId}`).emit('project:updated', project);
  }
  emitProjectDeleted(teamId: string, projectId: string) {
    this.server.to(`team:${teamId}`).emit('project:deleted', { projectId });
  }

  emitTeamCreated(orgId: string, team: unknown) {
    this.server.to(`org:${orgId}`).emit('team:created', team);
  }
  emitTeamUpdated(teamId: string, team: unknown) {
    this.server.to(`team:${teamId}`).emit('team:updated', team);
  }

  emitOrgUpdated(orgId: string, org: unknown) {
    this.server.to(`org:${orgId}`).emit('org:updated', org);
  }

  emitOrgMemberAdded(orgId: string, member: { userId: string; role: string }) {
    this.server.to(`org:${orgId}`).emit('org:member_added', member);
  }

  emitTeamDeleted(orgId: string, teamId: string) {
    this.server.to(`org:${orgId}`).emit('team:deleted', { teamId });
  }

  emitProjectMemberAdded(projectId: string, member: ProjectMemberEntity) {
    this.server.to(`project:${projectId}`).emit('project:member_added', member);
  }
  emitProjectMemberRemoved(projectId: string, userId: string) {
    this.server.to(`project:${projectId}`).emit('project:member_removed', { userId });
  }

  emitTeamMemberAdded(teamId: string, member: TeamMemberEntity) {
    this.server.to(`team:${teamId}`).emit('team:member_added', member);
  }
  emitTeamMemberUpdated(teamId: string, member: TeamMemberEntity) {
    this.server.to(`team:${teamId}`).emit('team:member_updated', member);
  }
  emitTeamMemberRemoved(teamId: string, userId: string) {
    this.server.to(`team:${teamId}`).emit('team:member_removed', { userId });
  }

  // assignments, invites, mentions
  emitNotification(userId: string, notification: unknown) {
    this.server.to(`user:${userId}`).emit('notification', notification);
  }

  async disconnectUser(userId: string, reason = 'Account access revoked') {
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      this.server.to(socket.id).emit('force-disconnect', { reason });
      socket.disconnect(true);
    }
  }

  async evictFromRoom(userId: string, room: string, reason: string) {
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    for (const socket of sockets) {
      if (socket.rooms.has(room)) {
        socket.leave(room);
        this.server.to(socket.id).emit('access-revoked', { room, reason });
      }
    }
  }

  // membership checks
  private async assertOrgMembership(userId: string, orgId: string): Promise<void> {
    const membership = await this.prisma.orgMember.findFirst({
      where: { userId, orgId, org: { deletedAt: null } },
      select: { id: true },
    });
    if (!membership) {
      throw new WsException('You are not a member of this organization');
    }
  }

  private async assertTeamMembership(userId: string, teamId: string): Promise<void> {
    const membership = await this.prisma.teamMember.findFirst({
      where: {
        userId,
        teamId,
        team: {
          deletedAt: null,
          org: {
            deletedAt: null,
            members: { some: { userId } },
          },
        },
      },
      select: { id: true },
    });
    if (!membership) {
      throw new WsException('You are not a member of this team');
    }
  }

  private async assertProjectMembership(userId: string, projectId: string): Promise<void> {
    const membership = await this.prisma.projectMember.findFirst({
      where: {
        userId,
        projectId,
        project: {
          deletedAt: null,
          team: {
            deletedAt: null,
            org: {
              deletedAt: null,
              members: { some: { userId } },
            },
          },
        },
      },
      select: { id: true },
    });
    if (!membership) {
      throw new WsException('You are not a member of this project');
    }
  }

  private async authenticateSocket(
    socket: AuthenticatedSocket,
    next: (err?: Error) => void,
  ): Promise<void> {
    const token =
      (socket.handshake.auth?.token as string | undefined) ??
      socket.handshake.headers.authorization?.split(' ')[1];

    if (!token) {
      next(new Error('Unauthorized'));
      return;
    }

    try {
      const payload = this.jwtService.verify<JwtPayload & { iat: number }>(token);
      const revoked = await this.tokensService.isIssuedBeforeRevocation(payload.sub, payload.iat);
      if (revoked) {
        next(new Error('Unauthorized'));
        return;
      }
      socket.data.user = payload;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  }
}
