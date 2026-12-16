import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Post,
  Put,
  Req,
} from "@nestjs/common";
import type { Request } from "express";

import { AuthService } from "../auth/auth.js";
import { ApiError, parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { pushRequests } from "./contracts.js";
import { disable, status, subscribe } from "./subscriptions.js";

export const BASYA_PUSH_PUBLIC_KEY = Symbol("BASYA_PUSH_PUBLIC_KEY");

@Controller("account/push")
export class PushController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(BASYA_PUSH_PUBLIC_KEY) private readonly publicKey: string | null,
  ) {}

  @Get("config")
  async config(@Req() request: Request) {
    await this.auth.account(requireSessionToken(request));
    return { enabled: this.publicKey !== null, publicKey: this.publicKey };
  }

  @Post("status")
  @HttpCode(200)
  status(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const { endpoint } = parse(pushRequests.status, body);
    return this.auth.asOwner(token, (tx, owner) =>
      status(tx, owner.id, endpoint),
    );
  }

  @Put("subscription")
  enable(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const input = parse(pushRequests.subscribe, body);
    return this.auth.asOwnerExclusive(token, (tx, owner, hash) => {
      if (this.publicKey === null)
        throw new ApiError(503, "PUSH_DISABLED", 120);
      return subscribe(tx, owner.id, hash, input);
    });
  }

  @Delete("subscription")
  @HttpCode(204)
  disable(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const reference = parse(pushRequests.remove, body);
    return this.auth.asOwnerExclusive(token, (tx, owner) =>
      disable(tx, owner.id, reference),
    );
  }
}
