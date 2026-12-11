import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { FastifyServerOptions } from 'fastify';

/**
 * Clients reach the agent through the Host's reverse proxy, which connects
 * over the Docker network and forwards the client address in X-Forwarded-For.
 * Trusting forwarding only from loopback and private-network peers makes
 * `request.ip` the client the proxy saw, so per-client limits (the request
 * throttler and login attempts) count each client instead of treating every
 * client behind the proxy as one. A public peer's forwarding header is
 * ignored, and calls without one keep their own address. (Fastify ignores a
 * plain hop count, since it cannot tell whether the peer is the proxy.)
 */
export const TRUSTED_PROXIES = 'loopback, linklocal, uniquelocal';

const MAX_PARAM_LENGTH = 128;

export function isOverlengthRequestStatePath(url: string): boolean {
  const match = /^\/api\/conversations\/([^/?]+)\/requests\/([^/?]+)\/?$/.exec(url.split('?')[0]);
  if (!match) return false;
  try {
    return decodeURIComponent(match[1]).length <= MAX_PARAM_LENGTH && decodeURIComponent(match[2]).length > MAX_PARAM_LENGTH;
  } catch {
    return false;
  }
}

export function createHttpAdapter(): FastifyAdapter {
  const options: FastifyServerOptions = {
    trustProxy: TRUSTED_PROXIES,
    routerOptions: {
      maxParamLength: MAX_PARAM_LENGTH,
      onBadUrl: (_path, _request, reply) => {
        reply.writeHead(400, { 'Content-Type': 'application/json' });
        reply.end(JSON.stringify({ statusCode: 400, message: 'Invalid URL', error: 'BadRequestException' }));
      },
      onMaxParamLength: (path, request, reply) => {
        const requestState = request.method === 'GET' && isOverlengthRequestStatePath(path);
        const statusCode = requestState ? 400 : 414;
        reply.writeHead(statusCode, { 'Content-Type': 'application/json' });
        reply.end(JSON.stringify({ statusCode, message: requestState ? 'Invalid requestId' : 'URL parameter too long', error: 'BadRequestException' }));
      },
    },
  };
  return new FastifyAdapter(options);
}
