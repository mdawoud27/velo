import { createServer, Server as HttpServer } from 'node:http';
import Redis from 'ioredis';
import { AddressInfo } from 'node:net';
import { io, Socket } from 'socket.io-client';
import { Server } from 'socket.io';
import { AuthenticatedSocket, JwtPayload } from 'src/auth/interfaces';
import { RedisService } from 'src/redis/redis.service';
import { RealtimeGateway } from './realtime.gateway';

jest.setTimeout(15000);

function waitForReady(client: Redis): Promise<void> {
  if (client.status === 'ready') return Promise.resolve();

  return new Promise((resolve, reject) => {
    client.once('ready', resolve);
    client.once('error', reject);
  });
}

function waitForSocketEvent<T>(client: Socket, event: string): Promise<T> {
  return new Promise((resolve) => client.once(event, resolve));
}

async function listen(server: HttpServer): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  if (!server?.engine) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function connect(url: string, token: string): Promise<Socket> {
  const client = io(url, {
    auth: { token },
    forceNew: true,
    reconnection: false,
    transports: ['websocket'],
  });

  return new Promise((resolve, reject) => {
    client.once('connect', () => resolve(client));
    client.once('connect_error', reject);
  });
}

describe('RealtimeGateway Redis adapter integration', () => {
  let baseRedisA: Redis;
  let baseRedisB: Redis;
  let gatewayA: RealtimeGateway;
  let gatewayB: RealtimeGateway;
  let ioA: Server;
  let ioB: Server;
  let httpA: HttpServer;
  let httpB: HttpServer;
  let clientB: Socket;

  beforeAll(async () => {
    const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
    baseRedisA = new Redis(redisUrl);
    baseRedisB = new Redis(redisUrl);
    await Promise.all([waitForReady(baseRedisA), waitForReady(baseRedisB)]);

    const prisma = {
      orgMember: { findUnique: jest.fn() },
      teamMember: { findUnique: jest.fn() },
      projectMember: { findUnique: jest.fn().mockResolvedValue({ userId: 'remote-user' }) },
    } as any;
    const jwtService = {
      verify: jest.fn((token: string) => ({ sub: token, iat: 1 }) as JwtPayload & { iat: number }),
    } as any;
    const tokensService = { isIssuedBeforeRevocation: jest.fn().mockResolvedValue(false) } as any;
    gatewayA = new RealtimeGateway(prisma, jwtService, tokensService, {
      getClient: () => baseRedisA,
    } as RedisService);
    gatewayB = new RealtimeGateway(prisma, jwtService, tokensService, {
      getClient: () => baseRedisB,
    } as RedisService);

    httpA = createServer();
    httpB = createServer();
    ioA = new Server(httpA);
    ioB = new Server(httpB);
    gatewayA.server = ioA;
    gatewayB.server = ioB;
    gatewayA.afterInit(ioA);
    gatewayB.afterInit(ioB);
    ioA.on('connection', (socket) => void gatewayA.handleConnection(socket as AuthenticatedSocket));
    ioB.on('connection', (socket) => {
      void gatewayB.handleConnection(socket as AuthenticatedSocket);
      socket.on(
        'test:join-project',
        async (projectId: string, acknowledge: (error?: string) => void) => {
          try {
            await gatewayB.handleJoinProject(socket as AuthenticatedSocket, { projectId });
            acknowledge();
          } catch (error) {
            acknowledge((error as Error).message);
          }
        },
      );
    });

    await Promise.all([listen(httpA), listen(httpB)]);
    clientB = await connect(
      `http://127.0.0.1:${(httpB.address() as AddressInfo).port}`,
      'remote-user',
    );
  });

  afterAll(async () => {
    clientB?.disconnect();
    await Promise.all([closeServer(ioA), closeServer(ioB)]);
    await Promise.all([gatewayA?.onApplicationShutdown(), gatewayB?.onApplicationShutdown()]);
    await Promise.all([baseRedisA?.quit(), baseRedisB?.quit()]);
  });

  it('delivers room events and evicts sockets across gateway instances', async () => {
    const joined = new Promise<void>((resolve, reject) => {
      clientB.emit('test:join-project', 'project-1', (error?: string) =>
        error ? reject(new Error(error)) : resolve(),
      );
    });
    await joined;

    const taskCreated = waitForSocketEvent<{ id: string }>(clientB, 'task:created');
    gatewayA.emitTaskCreated('project-1', { id: 'task-1' } as any);
    await expect(taskCreated).resolves.toEqual({ id: 'task-1' });

    const remoteSockets = await ioA.in('project:project-1').fetchSockets();
    expect(remoteSockets.map((socket) => socket.data.user.sub)).toContain('remote-user');

    const revoked = waitForSocketEvent<{ room: string; reason: string }>(clientB, 'access-revoked');
    await gatewayA.evictFromRoom('remote-user', 'project:project-1', 'membership removed');
    await expect(revoked).resolves.toEqual({
      room: 'project:project-1',
      reason: 'membership removed',
    });

    await expect(ioA.in('project:project-1').fetchSockets()).resolves.toHaveLength(0);
  });
});
