import { Redis } from 'ioredis';
import { BullMqQueue } from '../../server/queue/bullmqQueue';
import { InMemoryQueue } from '../../server/queue/inMemoryQueue';
import { describeQueueContract } from './queueContract';
import { createRedisConnection } from '../../server/queue/redis';
import { Queue } from 'bullmq';

describeQueueContract(
  'InMemoryQueue',
  async ({ store, bus, config }) => {
    const queue = new InMemoryQueue({ store, bus, config });
    return {
      queue,
      deadLetters: async () => [...queue.deadLetters()],
      cleanup: () => queue.close(),
    };
  },
  { fakeTimers: true },
);

const redisUrl = process.env.TEST_REDIS_URL;

// PENDING: no Redis is available on the development machine, so this suite has NOT been run against live Redis.
describeQueueContract(
  'BullMqQueue (live Redis)',
  async ({ store, bus, config }) => {
    const url = redisUrl as string;
    const flush = new Redis(url);
    await flush.flushdb(); // TEST_REDIS_URL must point at a disposable database
    await flush.quit();
    const queue = new BullMqQueue({ store, bus, config, createConnection: role => createRedisConnection(url, role) });
    return {
      queue,
      deadLetters: async () => {
        const c = new Redis(url, { maxRetriesPerRequest: null });
        const dead = new Queue('arcwise-analysis-dead', { connection: c });
        const jobs = await dead.getJobs(['waiting', 'completed', 'failed', 'delayed']);
        await dead.close();
        await c.quit();
        return jobs.map(j => j.data);
      },
      cleanup: () => queue.close(),
    };
  },
  { fakeTimers: false, skip: !redisUrl, skipReason: 'TEST_REDIS_URL is not set (no Redis available); live BullMQ contract run is PENDING' },
);
