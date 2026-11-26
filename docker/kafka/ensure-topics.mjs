import kafka from 'kafkajs';
import { CART_EVENTS, ORDER_EVENTS } from './dist/typeorm/libs/domains/src/index.js';
const brokers = process.env.KAFKA_BROKERS.split(',');
const admin = new kafka.Kafka({ brokers }).admin();
await admin.connect();
try {
  const topics = [...Object.values(CART_EVENTS), ...Object.values(ORDER_EVENTS)];
  await admin.createTopics({ waitForLeaders: true, topics: topics.map(topic => ({ topic })) });
} finally {
  await admin.disconnect();
}
