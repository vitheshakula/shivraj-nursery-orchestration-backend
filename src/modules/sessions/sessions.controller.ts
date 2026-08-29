import { Body, Controller, Get, Param, Post } from "@nestjs/common";
import { Role } from "@prisma/client";
import { SessionsService } from "./sessions.service";
import { StartSessionDto } from "./dto/start-session.dto";
import { IssueItemsDto } from "./dto/issue-items.dto";
import { ReturnItemsDto } from "./dto/return-items.dto";
import { Roles } from "../auth/decorators/roles.decorator";
import { CloseSessionDto } from "./dto/close-session.dto";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";

@Controller("sessions")
@Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get("active")
  async active() {
    return this.sessionsService.findActiveSessions();
  }

  @Post("start")
  async start(
    @Body() dto: StartSessionDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.sessionsService.startSession(dto, actor.id);
  }

  @Post(":id/issue")
  async issue(
    @Param("id") id: string,
    @Body() dto: IssueItemsDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.sessionsService.issueItems(id, dto, actor.id);
  }

  @Post(":id/return")
  async return(
    @Param("id") id: string,
    @Body() dto: ReturnItemsDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.sessionsService.returnItems(id, dto, actor.id);
  }

  @Get(":id/summary")
  async summary(@Param("id") id: string) {
    return this.sessionsService.getSessionSummary(id);
  }

  @Post(":id/close")
  async close(
    @Param("id") id: string,
    @Body() dto: CloseSessionDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.sessionsService.closeSession(id, dto, actor.id);
  }
}
