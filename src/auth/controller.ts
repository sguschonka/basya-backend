import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { AuthService } from "./auth.js";
import { authRequests } from "./contracts.js";
import { pushRequests } from "../push/contracts.js";

const ip = (req: Request) =>
  (req.ip ?? req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/u, "");

@Controller()
export class AccountController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post("auth/register")
  register(@Req() request: Request, @Body() body: unknown) {
    const input = parse(authRequests.register, body);
    return this.auth.register(input.email, input.password, ip(request));
  }

  @Post("auth/login")
  @HttpCode(200)
  login(@Req() request: Request, @Body() body: unknown) {
    const input = parse(authRequests.login, body);
    return this.auth.login(input.email, input.password, ip(request));
  }

  @Post("auth/google")
  @HttpCode(200)
  google(@Req() request: Request, @Body() body: unknown) {
    return this.auth.googleSignIn(
      parse(authRequests.google, body).idToken,
      ip(request),
    );
  }

  @Post("auth/logout")
  @HttpCode(204)
  logout(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    // The optional client hint does not authorize revocation of another session.
    parse(pushRequests.logout, body ?? {});
    return this.auth.logout(token);
  }

  @Get("account")
  account(@Req() request: Request) {
    return this.auth.account(requireSessionToken(request));
  }

  @Post("auth/delete-challenge")
  deleteChallenge(@Req() request: Request) {
    return this.auth.deleteChallenge(requireSessionToken(request), ip(request));
  }

  @Delete("account")
  @HttpCode(204)
  deleteAccount(@Req() request: Request, @Body() body: unknown) {
    return this.auth.deleteAccount(
      requireSessionToken(request),
      parse(authRequests.deleteAccount, body),
      ip(request),
    );
  }
}
