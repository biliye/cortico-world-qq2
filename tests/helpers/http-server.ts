import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';

/** 部分系统的 listen(0) 会分到 1720、1723 等 fetch 禁用端口，测试 HTTP 服务只用高位端口。 */
export async function listenForFetch(server: Server): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    const port = randomInt(49152, 65536);
    try {
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      return port;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw err;
    }
  }
}
