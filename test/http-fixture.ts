import {createServer} from 'node:http';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';

export async function serveFixture(handler: (request: Request) => Response | Promise<Response>) {
    const server = createServer(async (incoming, outgoing) => {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
        const response = await handler(new Request(new URL(incoming.url!, 'http://localhost'), {
            method: incoming.method, headers: incoming.headers as Record<string, string>, body,
        }));
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
        stop: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}
