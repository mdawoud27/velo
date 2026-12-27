import { WsException } from '@nestjs/websockets';
import { RealtimeGateway } from './realtime.gateway';

function makePrisma() {
  return {
    orgMember: { findFirst: jest.fn() },
    teamMember: { findFirst: jest.fn() },
    projectMember: { findFirst: jest.fn() },
  } as any;
}

function makeJwtService() {
  return { verify: jest.fn() } as any;
}

function makeTokensService() {
  return { isIssuedBeforeRevocation: jest.fn().mockResolvedValue(false) } as any;
}

function makeRedisClient() {
  return {
    on: jest.fn(),
    off: jest.fn(),
    psubscribe: jest.fn().mockResolvedValue(1),
    subscribe: jest.fn().mockResolvedValue(3),
    punsubscribe: jest.fn().mockResolvedValue(1),
    unsubscribe: jest.fn().mockResolvedValue(3),
    publish: jest.fn().mockResolvedValue(0),
    quit: jest.fn().mockResolvedValue('OK'),
  };
}

function makeRedisService(pubClient = makeRedisClient(), subClient = makeRedisClient()) {
  const duplicate = jest.fn().mockReturnValueOnce(pubClient).mockReturnValueOnce(subClient);
  return {
    getClient: jest.fn().mockReturnValue({ duplicate }),
    __pubClient: pubClient,
    __subClient: subClient,
    __duplicate: duplicate,
  } as any;
}

function makeServer() {
  const toEmit = { emit: jest.fn() };
  return {
    adapter: jest.fn(),
    use: jest.fn(),
    to: jest.fn().mockReturnValue(toEmit),
    in: jest.fn().mockReturnValue({ fetchSockets: jest.fn().mockResolvedValue([]) }),
    __toEmit: toEmit,
  } as any;
}

function makeSocket(userId = 'u-1') {
  return {
    id: 'sock-1',
    data: { user: { sub: userId } },
    join: jest.fn().mockResolvedValue(undefined),
    leave: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn(),
    to: jest.fn().mockReturnValue({ emit: jest.fn() }),
    on: jest.fn(),
    rooms: new Set(['sock-1']),
  } as any;
}

describe('RealtimeGateway', () => {
  let gateway: RealtimeGateway;
  let prisma: ReturnType<typeof makePrisma>;
  let server: ReturnType<typeof makeServer>;
  let redisService: ReturnType<typeof makeRedisService>;

  beforeEach(() => {
    prisma = makePrisma();
    server = makeServer();
    redisService = makeRedisService();
    gateway = new RealtimeGateway(prisma, makeJwtService(), makeTokensService(), redisService);
    gateway.server = server;
  });

  describe('lifecycle', () => {
    it('afterInit attaches Redis adapter using dedicated duplicated clients', () => {
      gateway.afterInit(server);

      expect(redisService.__duplicate).toHaveBeenCalledTimes(2);
      expect(redisService.__pubClient.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(redisService.__subClient.on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(server.adapter).toHaveBeenCalledWith(expect.any(Function));
      expect(server.use).toHaveBeenCalledWith(expect.any(Function));
    });

    it('onApplicationShutdown quits adapter clients once', async () => {
      gateway.afterInit(server);

      await gateway.onApplicationShutdown();
      await gateway.onApplicationShutdown();

      expect(redisService.__pubClient.quit).toHaveBeenCalledTimes(1);
      expect(redisService.__subClient.quit).toHaveBeenCalledTimes(1);
    });
  });

  describe('handleConnection', () => {
    it('joins user personal room', async () => {
      const client = makeSocket('user-100');
      await gateway.handleConnection(client);

      expect(client.join).toHaveBeenCalledWith('user:user-100');
    });
  });

  describe('room joins and leaves', () => {
    it('handleJoinOrg joins org room when membership exists', async () => {
      prisma.orgMember.findFirst.mockResolvedValueOnce({ id: 'om-1' });
      const client = makeSocket('u-1');

      await gateway.handleJoinOrg(client, { orgId: 'org-1' });

      expect(client.join).toHaveBeenCalledWith('org:org-1');
      expect(client.emit).toHaveBeenCalledWith('joined', { scope: 'org', orgId: 'org-1' });
    });

    it('handleJoinOrg throws WsException when membership does not exist', async () => {
      prisma.orgMember.findFirst.mockResolvedValueOnce(null);
      const client = makeSocket('u-1');

      await expect(gateway.handleJoinOrg(client, { orgId: 'org-1' })).rejects.toThrow(WsException);
    });

    it('handleJoinTeam verifies non-deleted org membership before joining', async () => {
      prisma.teamMember.findFirst.mockResolvedValueOnce(null);
      const client = makeSocket('u-1');

      await expect(gateway.handleJoinTeam(client, { teamId: 'team-1' })).rejects.toThrow(
        WsException,
      );
      expect(prisma.teamMember.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'u-1',
            teamId: 'team-1',
            team: expect.objectContaining({
              deletedAt: null,
              org: expect.objectContaining({
                deletedAt: null,
                members: { some: { userId: 'u-1' } },
              }),
            }),
          }),
        }),
      );
    });

    it('handleJoinProject verifies non-deleted org membership before joining', async () => {
      prisma.projectMember.findFirst.mockResolvedValueOnce(null);
      const client = makeSocket('u-1');

      await expect(gateway.handleJoinProject(client, { projectId: 'proj-1' })).rejects.toThrow(
        WsException,
      );
      expect(prisma.projectMember.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'u-1',
            projectId: 'proj-1',
            project: expect.objectContaining({
              deletedAt: null,
              team: expect.objectContaining({
                deletedAt: null,
                org: expect.objectContaining({
                  deletedAt: null,
                  members: { some: { userId: 'u-1' } },
                }),
              }),
            }),
          }),
        }),
      );
    });

    it('handleLeaveOrg leaves room and emits consistent ack', async () => {
      const client = makeSocket('u-1');
      client.rooms.add('org:org-1');

      await gateway.handleLeaveOrg(client, { orgId: 'org-1' });

      expect(client.leave).toHaveBeenCalledWith('org:org-1');
      expect(client.emit).toHaveBeenCalledWith('left', {
        scope: 'org',
        orgId: 'org-1',
        left: true,
      });
    });

    it('handleLeaveTeam does not call leave when not in room', async () => {
      const client = makeSocket('u-1');

      await gateway.handleLeaveTeam(client, { teamId: 'team-1' });

      expect(client.leave).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith('left', {
        scope: 'team',
        teamId: 'team-1',
        left: false,
      });
    });

    it('handleLeaveProject broadcasts user:left only when client was in room', async () => {
      const notJoined = makeSocket('u-1');
      await gateway.handleLeaveProject(notJoined, { projectId: 'proj-1' });
      expect(notJoined.leave).not.toHaveBeenCalled();
      expect(notJoined.to).not.toHaveBeenCalled();
      expect(notJoined.emit).toHaveBeenCalledWith('left', {
        scope: 'project',
        projectId: 'proj-1',
        left: false,
      });

      const joined = makeSocket('u-1');
      joined.rooms.add('project:proj-1');
      await gateway.handleLeaveProject(joined, { projectId: 'proj-1' });
      expect(joined.leave).toHaveBeenCalledWith('project:proj-1');
      expect(joined.to).toHaveBeenCalledWith('project:proj-1');
      expect(joined.emit).toHaveBeenCalledWith('left', {
        scope: 'project',
        projectId: 'proj-1',
        left: true,
      });
    });
  });

  describe('emitters', () => {
    it('emitTaskCreated emits to project room', () => {
      gateway.emitTaskCreated('p-1', { id: 't-1' } as any);
      expect(server.to).toHaveBeenCalledWith('project:p-1');
      expect(server.__toEmit.emit).toHaveBeenCalledWith('task:created', { id: 't-1' });
    });

    it('emitNotification emits to user personal room', () => {
      gateway.emitNotification('u-1', { title: 'Hello' });
      expect(server.to).toHaveBeenCalledWith('user:u-1');
      expect(server.__toEmit.emit).toHaveBeenCalledWith('notification', { title: 'Hello' });
    });
  });
});
