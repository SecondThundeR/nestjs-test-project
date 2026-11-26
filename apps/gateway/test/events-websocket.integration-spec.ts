import { once } from 'node:events';
import type { Server } from 'node:http';

import { SERVICE_NAMES } from '@app/config';
import { CART_EVENTS, ORDER_EVENTS, OrderStatus, UserRole } from '@app/domains';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import { WebSocket } from 'ws';

import { EventsController } from '../src/events/events.controller.js';
import { EventsWebSocket } from '../src/events/events.websocket.js';
import { GatewayModule } from '../src/gateway.module.js';

describe('WebSocket events integration', () => {
  let app: INestApplication<Server>;
  let base: string;
  const clients = new Set<WebSocket>();

  beforeAll(async () => {
    const builder = Test.createTestingModule({ imports: [GatewayModule] });
    for (const name of Object.values(SERVICE_NAMES)) {
      builder.overrideProvider(name).useValue({
        send: vi.fn((_pattern: string, sid: string) =>
          sid === 'revoked'
            ? throwError(() => new Error('Session revoked'))
            : of({ success: true }),
        ),
      });
    }
    app = (await builder.compile()).createNestApplication();
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.get(EventsWebSocket).attach(app.getHttpServer());
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterEach(() => {
    for (const client of clients) client.terminate();
    clients.clear();
  });

  afterAll(async () => {
    await app.close();
  });

  function token(sub: string, sid: string, expiresIn = 60): string {
    return new JwtService({ secret: process.env.JWT_SECRET }).sign(
      { sub, sid, role: UserRole.REGULAR, email: `${sub}@example.com` },
      { expiresIn },
    );
  }

  async function connect() {
    const client = new WebSocket(
      `${base.replace('http:', 'ws:')}/api/v1/events/ws`,
    );
    clients.add(client);
    await once(client, 'open');
    return client;
  }

  function authenticate(client: WebSocket, accessToken: string) {
    client.send(JSON.stringify({ type: 'auth', accessToken }));
  }

  it('routes cart and order events by owner and closes only the logged-out session', async () => {
    const alice = await connect();
    const bob = await connect();
    const aliceToken = token('alice', 'alice-session');
    const aliceReady = once(alice, 'message');
    const bobReady = once(bob, 'message');
    authenticate(alice, aliceToken);
    authenticate(bob, token('bob', 'bob-session'));
    expect((await aliceReady)[0].toString()).toBe('{"type":"ready","data":{}}');
    await bobReady;

    const aliceFrames: string[] = [];
    alice.on('message', (raw) => {
      if (Buffer.isBuffer(raw)) aliceFrames.push(raw.toString());
    });
    const bobNext = once(bob, 'message');
    const events = app.get(EventsController);
    events.paid({
      userId: 'alice',
      orderId: 'order-1',
      status: OrderStatus.PAID,
    });
    events.cartUpdated({ userId: 'alice' });
    events.paid({
      userId: 'bob',
      orderId: 'order-2',
      status: OrderStatus.PAID,
    });
    expect((await bobNext)[0].toString()).toBe(
      JSON.stringify({ type: ORDER_EVENTS.PAID, data: { orderId: 'order-2' } }),
    );

    const aliceClosed = once(alice, 'close');
    const response = await fetch(`${base}/api/v1/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(response.ok).toBe(true);
    expect((await aliceClosed)[0]).toBe(1008);
    expect(bob.readyState).toBe(WebSocket.OPEN);
    expect(aliceFrames.map((frame) => JSON.parse(frame))).toEqual([
      { type: ORDER_EVENTS.PAID, data: { orderId: 'order-1' } },
      { type: CART_EVENTS.UPDATED, data: {} },
    ]);
  });

  it.each([
    ['invalid', () => 'bad-token'],
    ['expired', () => token('alice', 's', -1)],
    ['revoked', () => token('alice', 'revoked')],
  ])(
    'rejects a %s token or session before sending ready',
    async (_label, accessToken) => {
      const client = await connect();
      const received = vi.fn();
      client.on('message', received);
      const closed = once(client, 'close');
      authenticate(client, accessToken());
      expect((await closed)[0]).toBe(1008);
      expect(received).not.toHaveBeenCalled();
    },
  );
});
