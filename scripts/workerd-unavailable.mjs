#!/usr/bin/env node
// Stand-in for workerd when the installed binary cannot execute on this host
// (for example Alpine/musl with a glibc-linked workerd). Miniflare waits forever
// for its stdin write to finish when workerd fails to spawn, so drain stdin and
// exit with a clear error instead of hanging.
process.stdin.resume();
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  process.stderr.write(
    'workerd cannot run on this system. The installed workerd binary is linked against glibc; on Alpine/musl it cannot start. Existing generated runtime types can still be reused, but generating runtime types requires a host where workerd is supported.\n',
  );
  process.exit(1);
});
