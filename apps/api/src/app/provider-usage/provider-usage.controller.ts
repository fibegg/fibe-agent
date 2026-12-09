import { Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { ProviderUsageService } from './provider-usage.service';

@Controller('provider-usage')
@UseGuards(AgentAuthGuard)
export class ProviderUsageController {
  constructor(private readonly usage: ProviderUsageService) {}

  @Get()
  get() {
    return { providerUsage: this.usage.getSnapshot() };
  }

  @Post('refresh')
  @HttpCode(200)
  async refresh() {
    return { providerUsage: await this.usage.refresh() };
  }
}
