import { Body, Controller, Get, Post } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { LoginAccountThrottle } from "../../common/guards/client-ip-throttler.guard";
import { Role } from "@prisma/client";
import { AuthenticatedUser } from "../../common/auth/authenticated-user";
import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Public } from "../../common/decorators/public.decorator";
import { Roles } from "./decorators/roles.decorator";
import { AuthService } from "./auth.service";
import { LoginDto } from "./dto/login.dto";

@Controller("auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post("login")
  @Public()
  // Per client address: 20 a minute across all accounts. Per client and account: 5 (module setup).
  @LoginAccountThrottle()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async login(@Body() loginDto: LoginDto) {
    return this.authService.login(loginDto);
  }

  @Get("me")
  @Roles(Role.ADMIN, Role.MANAGER, Role.STAFF)
  me(@CurrentUser() user: AuthenticatedUser) {
    return user;
  }
}
