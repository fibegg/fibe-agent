import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import type { RuntimeStatusResponse } from '@shared/types';
import { Throttle } from '@nestjs/throttler';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { SendMessageDto } from './dto/send-message.dto';
import { InterruptAgentDto } from './dto/interrupt-agent.dto';
import { handleSendMessage } from './agent-send-message.handler';

@Controller('agent')
@UseGuards(AgentAuthGuard)
export class AgentController {
  constructor(
    private readonly orchestrator: OrchestratorService,
  ) {}

  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Get('status')
  getStatus(
    @Query('deliveryScope') deliveryScope?: string,
    @Query('conversationId') conversationId?: string,
  ): RuntimeStatusResponse & {
    deliveryScope?: ReturnType<OrchestratorService['resolveDeliveryScope']>;
  } {
    return {
      ...(deliveryScope === 'true' ? { deliveryScope: this.orchestrator.resolveDeliveryScope(conversationId) } : {}),
      authenticated: this.orchestrator.isAuthenticated,
      isProcessing: this.orchestrator.isProcessing,
      queueCount: this.orchestrator.queueCount,
      providerUsage: this.orchestrator.providerUsageSnapshot,
      ...(this.orchestrator.lastError
        ? { lastError: this.orchestrator.lastError }
        : {}),
    };
  }

  @Post('send-message')
  @HttpCode(HttpStatus.ACCEPTED)
  async sendMessage(
    @Body() body: SendMessageDto
  ): Promise<{ accepted: true; messageId: string }> {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text && !body.images?.length && !body.attachmentFilenames?.length) {
      throw new BadRequestException('text is required and must be non-empty');
    }
    const result = await this.orchestrator.sendMessageFromApi(
      text,
      body.conversationId,
      body.images,
      body.attachmentFilenames,
      body.busyPolicy,
      body.requestId,
      body.storeGeneration,
      body.responseFormat,
    );
    return handleSendMessage(result);
  }

  @Post('interrupt')
  @HttpCode(HttpStatus.ACCEPTED)
  interrupt(
    @Body() body: InterruptAgentDto
  ): ReturnType<OrchestratorService['interruptFromApi']> {
    return this.orchestrator.interruptFromApi(body.conversationId);
  }

  @Delete('queue/:turnId')
  async removeQueuedTurn(
    @Param('turnId') turnId: string,
    @Body() body: { conversationId?: string; conversation_id?: string },
  ): Promise<{ accepted: true; removed: boolean; conversationId?: string; queueCount?: number; messageId?: string }> {
    return {
      accepted: true,
      ...(await this.orchestrator.removeQueuedTurnFromApi(body.conversationId ?? body.conversation_id, turnId)),
    };
  }

  @Patch('queue/:turnId')
  async updateQueuedTurn(
    @Param('turnId') turnId: string,
    @Body() body: { conversationId?: string; conversation_id?: string; text?: string; policy?: 'queue' | 'steer' },
  ): Promise<{ accepted: true; updated: boolean; conversationId?: string; queueCount?: number; messageId?: string }> {
    return {
      accepted: true,
      ...(await this.orchestrator.updateQueuedTurnFromApi(body.conversationId ?? body.conversation_id, turnId, {
        text: body.text,
        policy: body.policy,
      })),
    };
  }

  @Post('queue/reorder')
  async reorderQueuedTurns(
    @Body() body: { conversationId?: string; conversation_id?: string; turnIds?: string[]; turn_ids?: string[] },
  ): Promise<{ accepted: true; reordered: boolean; conversationId?: string; queueCount?: number }> {
    return {
      accepted: true,
      ...(await this.orchestrator.reorderQueuedTurnsFromApi(body.conversationId ?? body.conversation_id, body.turnIds ?? body.turn_ids ?? [])),
    };
  }
}
