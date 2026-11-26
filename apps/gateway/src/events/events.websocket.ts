import type { Server } from 'node:http';

import { authConfig, type AuthConfig } from '@app/config';
import { jwtPayloadSchema } from '@app/domains';
import {
  Inject,
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Subscription } from 'rxjs';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';

import { EventsService } from './events.service.js';

const authFrameSchema = z.object({
  type: z.literal('auth'),
  accessToken: z.string().min(1),
});
const accessClaimsSchema = jwtPayloadSchema.extend({
  exp: z.number().int().positive(),
});

@Injectable()
export class EventsWebSocket implements BeforeApplicationShutdown {
  private readonly logger = new Logger(EventsWebSocket.name);
  private server?: WebSocketServer;

  constructor(
    @Inject(authConfig.KEY) private readonly auth: AuthConfig,
    private readonly jwt: JwtService,
    private readonly events: EventsService,
  ) {}

  attach(server: Server): void {
    this.server = new WebSocketServer({
      server,
      path: '/api/v1/events/ws',
      maxPayload: 8192,
    });
    this.server.on('error', (error) => this.logger.error(error.message));
    this.server.on('connection', (socket) => this.connect(socket));
  }

  private connect(socket: WebSocket): void {
    let subscription: Subscription | undefined;
    const reject = () => socket.close(1008, 'Authentication required');
    const deadline = setTimeout(reject, 5000);

    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(deadline);
      subscription?.unsubscribe();
    });
    socket.once('message', (raw, binary) => {
      clearTimeout(deadline);
      if (socket.readyState !== WebSocket.OPEN) return;
      if (binary || !Buffer.isBuffer(raw)) {
        reject();
        return;
      }

      try {
        const frame = authFrameSchema.parse(JSON.parse(raw.toString()));
        const claims = accessClaimsSchema.parse(
          this.jwt.verify(frame.accessToken, {
            secret: this.auth.secret,
            algorithms: ['HS256'],
          }),
        );

        subscription = this.events
          .stream(claims, { verifyOnConnect: true })
          .subscribe({
            next: ({ type, data }) => {
              if (socket.readyState !== WebSocket.OPEN) return;
              if (socket.bufferedAmount >= 64 * 1024) {
                socket.terminate();
                return;
              }
              socket.send(JSON.stringify({ type, data }));
            },
            complete: () => socket.close(1008, 'Session unavailable'),
          });
      } catch {
        reject();
      }
    });
  }

  beforeApplicationShutdown(): void {
    this.server?.close();
    for (const socket of this.server?.clients ?? []) socket.terminate();
  }
}
