import { Controller, Get, Inject, Req } from "@nestjs/common";
import type { Request } from "express";
import { AuthService } from "../../auth/auth.js";
import { requireSessionToken } from "../../http/session-token.js";
import { starterCareTemplates } from "./catalog.js";

@Controller("care/templates")
export class CareTemplatesController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Get()
  async list(@Req() request: Request) {
    await this.auth.account(requireSessionToken(request));
    return { templates: starterCareTemplates };
  }
}
