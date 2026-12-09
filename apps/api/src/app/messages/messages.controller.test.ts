import { describe, expect, test } from 'bun:test';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { ConversationManagerService } from '../conversation/conversation-manager.service';
import type { StoredMessage } from '../message-store/message-store.service';
import { MessagesController } from './messages.controller';

function message(id: string): StoredMessage {
  return { id, role: 'user', body: id, created_at: '2026-12-09T00:00:00.000Z' };
}

function bundle(messages: StoredMessage[]) {
  return {
    messageStore: { all: () => messages, count: () => messages.length },
    activityStore: { all: () => [] },
  };
}

function controller(defaultMessages: StoredMessage[], inboxMessages?: StoredMessage[]) {
  const defaultBundle = bundle(defaultMessages);
  const bundles = new Map([['default', defaultBundle]]);
  if (inboxMessages) bundles.set('inbox', bundle(inboxMessages));
  return new MessagesController({
    getOrCreate: () => defaultBundle,
    get: (id: string) => bundles.get(id),
  } as unknown as ConversationManagerService);
}

describe('GET /api/messages', () => {
  test('falls back to the inbox when the default history is empty', () => {
    const inbox = [message('inbox-message')];
    const messages = controller([], inbox);
    expect(messages.getAll()).toEqual(inbox);
    expect(messages.getAll('default')).toEqual([]);
  });

  test('serves default history when populated and honors an explicit inbox', () => {
    const defaultMessages = [message('default-message')];
    const inbox = [message('inbox-message')];
    const messages = controller(defaultMessages, inbox);
    expect(messages.getAll()).toEqual(defaultMessages);
    expect(messages.getAll('inbox')).toEqual(inbox);
  });

  test('returns an empty default history if the inbox is absent', () => {
    const messages = controller([]);
    expect(messages.getAll()).toEqual([]);
    expect(() => messages.getAll('inbox')).toThrow(NotFoundException);
    expect(() => messages.getAll(['inbox', 'default'])).toThrow(BadRequestException);
  });
});
