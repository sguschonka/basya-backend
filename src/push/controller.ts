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

import { parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { PushSubscriptionsService } from "./application/push-subscriptions.js";
import { pushRequests } from "./contracts.js";

@Controller("account/push")
export class PushController {
  constructor(
    @Inject(PushSubscriptionsService)
    private readonly subscriptions: PushSubscriptionsService,
  ) {}

  @Get("config")
  config(@Req() request: Request) {
    return this.subscriptions.config(requireSessionToken(request));
  }

  @Post("status")
  @HttpCode(200)
  status(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const { endpoint } = parse(pushRequests.status, body);
    return this.subscriptions.status(token, endpoint);
  }

  @Put("subscription")
  enable(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const input = parse(pushRequests.subscribe, body);
    return this.subscriptions.enable(token, input);
  }

  @Delete("subscription")
  @HttpCode(204)
  disable(@Req() request: Request, @Body() body: unknown) {
    const token = requireSessionToken(request);
    const reference = parse(pushRequests.remove, body);
    return this.subscriptions.disable(token, reference);
  }
}
