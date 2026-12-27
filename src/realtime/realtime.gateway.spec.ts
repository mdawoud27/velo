import { WsException } from '@nestjs/websockets';
import { RealtimeGateway } from './realtime.gateway';

function makePrisma() {
  return {
    orgMember: { findUnique: jest.fn() },
    teamMember: { findUnique: jest.fn() },
    projectMember: { findUnique: jest.fn() },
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

  describe('room joins', () => {
    it('handleJoinOrg joins org room when membership exists', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce({ userId: 'u-1', orgId: 'org-1' });
      const client = makeSocket('u-1');

      await gateway.handleJoinOrg(client, { orgId: 'org-1' });

      expect(client.join).toHaveBeenCalledWith('org:org-1');
      expect(client.emit).toHaveBeenCalledWith('joined', { scope: 'org', orgId: 'org-1' });
    });

    it('handleJoinOrg throws WsException when membership does not exist', async () => {
      prisma.orgMember.findUnique.mockResolvedValueOnce(null);
      const client = makeSocket('u-1');

      await expect(gateway.handleJoinOrg(client, { orgId: 'org-1' })).rejects.toThrow(WsException);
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
