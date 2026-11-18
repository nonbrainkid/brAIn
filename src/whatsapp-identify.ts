import { z } from 'zod';
import { requireEnv } from './config.js';

const update = z.object({
  object: z.literal('whatsapp_agent_platform'),
  entry: z.tuple([z.object({ id: z.string().regex(/^\d{1,20}$/), changes: z.tuple([z.object({
    field: z.literal('messages'),
    value: z.object({ messages: z.array(z.object({ from: z.string().regex(/^user:[^\s\x00-\x1f\x7f]{1,256}$/u) })) }),
  })]) })]),
});

try {
  const token = requireEnv('WHATSAPP_AGENT_TOKEN');
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Invalid token');
  const response = await fetch('https://api.whatsapp.com/agent/v1/updates?offset=0&limit=50&timeout=5', {
    headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('WhatsApp identity request failed');
  const result = response.status === 204 ? null : update.parse(await response.json());
  const incoming = result?.entry[0].changes[0].value.messages ?? [];
  const creators = new Set(incoming.map(({ from }) => from));
  if (creators.size === 0) {
    console.error('No creator message yet. Send a test message to your WhatsApp agent and run this command again.');
    process.exitCode = 1;
  } else if (creators.size !== 1 || !result) {
    throw new Error('WhatsApp creator is ambiguous');
  } else {
    console.log(`WHATSAPP_AGENT_ID=${result.entry[0].id}`);
    console.log(`WHATSAPP_CREATOR_ID=${[...creators][0]}`);
  }
} catch {
  console.error('WhatsApp identity lookup failed. Check the agent credential and availability in the app.');
  process.exitCode = 1;
}
