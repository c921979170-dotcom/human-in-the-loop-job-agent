import {
  BridgeHeartbeatSchema,
  MessageEnvelopeSchema,
  type MessageEnvelope,
} from '@boss-auto/shared/contracts';

export type BridgeFramePorts = {
  send: (raw: string) => void;
  onEnvelope: (message: MessageEnvelope) => void;
};

export function handleBridgeFrame(raw: string, ports: BridgeFramePorts): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return false;
  }

  const heartbeat = BridgeHeartbeatSchema.safeParse(parsed);
  if (heartbeat.success) {
    ports.send(JSON.stringify(heartbeat.data));
    return true;
  }

  const envelope = MessageEnvelopeSchema.safeParse(parsed);
  if (!envelope.success) {
    return false;
  }
  ports.onEnvelope(envelope.data);
  return true;
}
