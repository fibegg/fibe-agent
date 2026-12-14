import { Module } from '@nestjs/common';
import { LocalMcpService } from './local-mcp.service';
import { FibeMcpDaemonService } from './fibe-mcp-daemon.service';
import { LocalMcpController } from './local-mcp.controller';
import { AgentAuthGuard } from '../auth/agent-auth.guard';
import { ConfigService } from '../config/config.service';
import { PlaygroundsService } from '../playgrounds/playgrounds.service';
import { PlaygroundBrowserService } from '../playgrounds/playground-browser.service';

@Module({
  controllers: [LocalMcpController],
  providers: [
    LocalMcpService,
    FibeMcpDaemonService,
    AgentAuthGuard,
    ConfigService,
    PlaygroundsService,
    PlaygroundBrowserService,
  ],
  exports: [LocalMcpService, FibeMcpDaemonService],
})
export class LocalMcpModule {}
