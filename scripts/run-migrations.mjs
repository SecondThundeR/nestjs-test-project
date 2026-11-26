import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const typeorm = require.resolve('typeorm/cli');

for (const service of ['products', 'orders', 'users', 'auth']) {
  const dataSource = `dist/typeorm/apps/${service}/src/data-source.js`;
  const result = spawnSync(
    process.execPath,
    [typeorm, 'migration:run', '-d', dataSource],
    {
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
