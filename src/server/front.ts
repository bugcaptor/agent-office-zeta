import type { Server } from 'node:http';
import { createServer, type Server as NetServer } from 'node:net';
import { capture } from '../cli/process.ts';

/** 한 포트에서 HTTP와 HTTPS를 함께 받는다. 먼저 http 주소로 연결해 둔 기기가 끊기지 않게 한다. */
export function front(plain: Server, secure: () => Server | null): NetServer {
  return createServer((socket) => {
    const quit = (): void => { socket.destroy(); };
    socket.on('error', quit);
    socket.setTimeout(30_000, quit); // 아무 말도 하지 않는 접속
    socket.once('data', (first) => {
      socket.pause();
      socket.setTimeout(0);
      socket.off('timeout', quit);
      socket.unshift(first);
      const server = first[0] === 0x16 ? secure() : plain; // 0x16: TLS 인사
      if (!server) return quit();
      server.emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
  });
}

/** Tailscale이 내주는 이 컴퓨터의 인증서. 개인 키는 파일로 남기지 않고 메모리에만 둔다. */
export async function certificate(name: string): Promise<{ cert: string; key: string }> {
  const r = await capture('tailscale', ['cert', '--cert-file=-', '--key-file=-', name], { timeout: 120_000 });
  const cert = r.out.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)?.join('\n');
  const key = /-----BEGIN (?:\w+ )?PRIVATE KEY-----[\s\S]+?-----END (?:\w+ )?PRIVATE KEY-----/.exec(r.out)?.[0];
  if (r.code === 0 && cert && key) return { cert, key };
  throw new Error(certError(r.err));
}
export function certError(err: string): string {
  if (/access denied|permission/i.test(err)) return 'Tailscale이 인증서를 내주지 않았습니다. 터미널에서 sudo tailscale set --operator=$USER 를 한 번 실행하세요';
  if (/does not support|not enabled|enable https|HTTPS/i.test(err)) return 'tailnet에 HTTPS가 꺼져 있습니다. Tailscale 관리 화면의 DNS에서 HTTPS Certificates를 켜세요';
  return `HTTPS 인증서를 받지 못했습니다: ${err.trim().split('\n').at(-1)?.slice(0, 200) || '알 수 없는 오류'}`;
}
