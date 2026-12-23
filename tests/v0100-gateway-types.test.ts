import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  buildGatewayIdempotencyKey,
  buildGatewaySessionKey,
  buildSlackDispatch,
  buildTelegramDispatch,
  normalizeTelegramWebhook,
  telegramChannel,
  toNormalizedInboundMessage,
  type DiscordDispatch,
  type GatewayDispatch,
  type NormalizedChannelMessage,
  type NormalizedInboundMessage,
  type SmsDispatch,
  type TelegramWebhookDispatch,
} from '@crowclaw/gateway';

describe('gateway dispatch types', () => {
  it('keeps the per-platform names as aliases of GatewayDispatch', () => {
    expectTypeOf<TelegramWebhookDispatch>().toEqualTypeOf<GatewayDispatch>();
    expectTypeOf<DiscordDispatch>().toEqualTypeOf<GatewayDispatch>();
    expectTypeOf<SmsDispatch>().toEqualTypeOf<GatewayDispatch>();

    const telegram = buildTelegramDispatch({ update_id: 1, message: { message_id: 1, text: 'hi', from: { id: 42 }, chat: { id: 99 } } });
    expect(telegram).toEqual({ sessionId: 'telegram:99', payload: { userMessage: 'hi', userId: '42', workspaceId: '99' } });
    const slack = buildSlackDispatch({ event: { channel: 'C1', user: 'U1', text: 'yo', ts: '1.0' } });
    expect(slack?.payload.userMessage).toBe('yo');
  });
});

describe('channel registry message type', () => {
  it('shares channelId/text/raw with NormalizedInboundMessage', () => {
    expectTypeOf<NormalizedChannelMessage['channelId']>().toEqualTypeOf<NormalizedInboundMessage['channelId']>();
    expectTypeOf<NormalizedChannelMessage['text']>().toEqualTypeOf<NormalizedInboundMessage['text']>();
    expectTypeOf<NormalizedChannelMessage['raw']>().toEqualTypeOf<NormalizedInboundMessage['raw']>();
  });

  it('maps adapter messages onto the pipeline shape without changing adapters', () => {
    const update = {
      update_id: 7,
      message: { message_id: 3, date: 1_700_000_000, text: 'hello', from: { id: 42, first_name: 'Ada' }, chat: { id: 99 } },
    };
    const adapterMessage = telegramChannel.normalizeInbound(update);
    expect(adapterMessage).toMatchObject({ platform: 'telegram', channelId: '99', senderId: '42', messageId: '3', text: 'hello' });

    const inbound = toNormalizedInboundMessage(adapterMessage!, 'telegram', '2024-01-01T00:00:00.000Z');
    const direct = normalizeTelegramWebhook(update)!;
    expect(inbound).toMatchObject({
      platform: direct.platform,
      channelId: direct.channelId,
      userId: direct.userId,
      text: direct.text,
      externalChatId: direct.externalChatId,
      externalUserId: direct.externalUserId,
      receivedAt: '2024-01-01T00:00:00.000Z',
      deliveryId: '3',
    });
    expect(buildGatewaySessionKey(inbound)).toBe(buildGatewaySessionKey(direct));
    expect(buildGatewayIdempotencyKey(inbound)).toBe('telegram:99:3');
  });
});
