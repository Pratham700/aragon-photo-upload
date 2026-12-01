// Queue strategy. One interface (see types.ts), two implementations, picked by APP_MODE.
import { CreateQueueCommand, DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { config, MODE } from '../config.js';
import type { Job, Queue } from '../types.js';

type Handler = (job: Job) => Promise<void>;

// In-process queue for the demo. Jobs die with the process (the sweeper
// re-enqueues them on startup) and it cannot span machines. Scale mode uses SQS.
class MemoryQueue implements Queue {
  #handler: Handler | undefined;
  #backlog: Job[] = [];
  #chain: Promise<void> = Promise.resolve(); // one job at a time keeps the demo laptop responsive

  async send(job: Job): Promise<void> {
    const handler = this.#handler;
    if (!handler) {
      this.#backlog.push(job);
      return;
    }
    this.#chain = this.#chain.then(async () => {
      try {
        await handler(job);
      } catch (err) {
        console.error('job failed, retrying in 1s', (err as Error).message);
        setTimeout(() => void this.send(job), 1000);
      }
    });
  }

  async consume(handler: Handler): Promise<void> {
    this.#handler = handler;
    for (const job of this.#backlog.splice(0)) await this.send(job);
  }
}

class SqsQueue implements Queue {
  readonly #name: string;
  readonly #maxReceives: number;
  readonly #client: SQSClient;
  #url: string | undefined;

  constructor({ endpoint, queueName, maxReceives }: typeof config.sqs) {
    this.#name = queueName;
    this.#maxReceives = maxReceives;
    this.#client = new SQSClient({
      region: config.s3.region,
      ...(endpoint && { endpoint, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } }),
    });
  }

  // Creates the queue + dead-letter queue if missing (idempotent). In production this is IaC.
  async #queueUrl(): Promise<string> {
    if (this.#url) return this.#url;
    const dlq = await this.#client.send(new CreateQueueCommand({ QueueName: `${this.#name}-dlq` }));
    const { Attributes } = await this.#client.send(new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }));
    const main = await this.#client.send(new CreateQueueCommand({
      QueueName: this.#name,
      Attributes: {
        VisibilityTimeout: '60', // a crashed worker's job reappears after 60s
        RedrivePolicy: JSON.stringify({ deadLetterTargetArn: Attributes?.QueueArn, maxReceiveCount: this.#maxReceives }),
      },
    }));
    if (!main.QueueUrl) throw new Error('SQS did not return a queue URL');
    return (this.#url = main.QueueUrl);
  }

  async send(job: Job): Promise<void> {
    await this.#client.send(new SendMessageCommand({ QueueUrl: await this.#queueUrl(), MessageBody: JSON.stringify(job) }));
  }

  async consume(handler: Handler): Promise<void> {
    const QueueUrl = await this.#queueUrl();
    for (;;) {
      try {
        // Long polling: no busy loop, no empty responses.
        const { Messages = [] } = await this.#client.send(new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 5, WaitTimeSeconds: 20 }));
        await Promise.all(Messages.map(async (message) => {
          try {
            await handler(JSON.parse(message.Body ?? '{}') as Job);
            await this.#client.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message.ReceiptHandle }));
          } catch (err) {
            // Not deleted => SQS redelivers after the visibility timeout, then dead-letters it.
            console.error('job failed, leaving for redelivery', (err as Error).message);
          }
        }));
      } catch (err) {
        console.error('queue poll failed', (err as Error).message);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }
}

export function createQueue(): Queue {
  return MODE === 'scale' ? new SqsQueue(config.sqs) : new MemoryQueue();
}
