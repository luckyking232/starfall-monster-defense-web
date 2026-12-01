import {expect,it} from 'vitest';
import { MessageWake } from '../../runtime/ui/worker-wake';

it('runs the next due slice once and ignores an old message after pause and rearm', async () => {
  const seen: string[] = [];
  const wake = new MessageWake();
  try {
    wake.request(() => seen.push('stale'));
    wake.cancel();
    await new Promise<void>(resolve => {
      wake.request(() => {seen.push('next');resolve();});
      wake.request(() => seen.push('duplicate'));
    });
    expect(seen).toEqual(['next']);
  } finally { wake.close(); }
});
