import { describe, expect, it } from 'vitest';
import type { NormalizedInboundMessage } from '@crowclaw/gateway';
import { RuntimeConfigStore } from '../packages/runtime-node/src/config-store.js';
import { EventBus } from '../packages/runtime-node/src/event-bus.js';
import {
  createGatewayAccessController,
  createGatewayActivityLog,
  pairingCodeMessage,
} from '../packages/runtime-node/src/gateway-wiring.js';

function telegramMessage(userId: string, chatType: 'private' | 'group' = 'private'): NormalizedInboundMessage {
  return {
    platform: 'telegram',
    channelId: chatType === 'private' ? userId : '-100200',
    userId,
    externalUserId: userId,
    externalChatId: userId,
    text: 'hi',
    raw: { message: { chat: { type: chatType } } },
    receivedAt: new Date().toISOString(),
  };
}

function setup() {
  const configStore = new RuntimeConfigStore();
  configStore.setGatewayConfig('telegram', { token: 't', dmPolicy: 'pairing', groupPolicy: 'pairing' } as never);
  const calls: Array<{ code: string; isGroup: boolean }> = [];
  const controller = createGatewayAccessController({
    configStore,
    eventBus: new EventBus(),
    gatewayActivityLog: createGatewayActivityLog(),
    notifyPairing: (_message, code, isGroup) => { calls.push({ code, isGroup }); },
  });
  return { controller, calls };
}

describe('gateway pairing notification', () => {
  it('notifies once per new pairing code, with the code the dashboard lists', async () => {
    const { controller, calls } = setup();
    const first = controller.enforceGatewayAccess(telegramMessage('42'));
    expect(first?.status).toBe(403);
    const body = (await first!.json()) as { pairingCode: string };
    expect(calls).toEqual([{ code: body.pairingCode, isGroup: false }]);

    controller.enforceGatewayAccess(telegramMessage('42'));
    expect(calls).toHaveLength(1);

    controller.enforceGatewayAccess(telegramMessage('43'));
    expect(calls).toHaveLength(2);
    expect(calls[1].code).not.toBe(body.pairingCode);
  });

  it('flags group chats so the reply is not posted to the group', () => {
    const { controller, calls } = setup();
    controller.enforceGatewayAccess(telegramMessage('77', 'group'));
    expect(calls.every((call) => call.isGroup)).toBe(true);
  });

  it('tells the sender what to do with the code', () => {
    const text = pairingCodeMessage('ABCD2345');
    expect(text).toContain('ABCD2345');
    expect(text).toMatch(/expires in 1 hour/);
  });
});
