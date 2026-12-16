import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { AuthService } from "../auth/auth.js";
import { petId, requests } from "../contracts.js";
import { PetsService } from "../pets/pets.js";
import { parse } from "./error.js";
import { requireSessionToken } from "./session-token.js";
import { openapi } from "./openapi.js";

const ip = (req: Request) =>
  (req.ip ?? req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/u, "");

@Controller()
export class HealthController {
  @Get("health")
  health() {
    return { status: "ok" };
  }

  @Get("openapi.json")
  documentation() {
    return openapi;
  }
}

@Controller()
export class AccountController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post("auth/register")
  register(@Req() request: Request, @Body() body: unknown) {
    const input = parse(requests.register, body);
    return this.auth.register(input.email, input.password, ip(request));
  }

  @Post("auth/login")
  @HttpCode(200)
  login(@Req() request: Request, @Body() body: unknown) {
    const input = parse(requests.login, body);
    return this.auth.login(input.email, input.password, ip(request));
  }

  @Post("auth/google")
  @HttpCode(200)
  google(@Req() request: Request, @Body() body: unknown) {
    return this.auth.googleSignIn(
      parse(requests.google, body).idToken,
      ip(request),
    );
  }

  @Post("auth/logout")
  @HttpCode(204)
  logout(@Req() request: Request) {
    return this.auth.logout(requireSessionToken(request));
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
      parse(requests.deleteAccount, body),
      ip(request),
    );
  }
}

@Controller("pets")
export class PetsController {
  constructor(@Inject(PetsService) private readonly pets: PetsService) {}

  @Get()
  list(@Req() request: Request) {
    return this.pets.list(requireSessionToken(request));
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    return this.pets.create(
      requireSessionToken(request),
      parse(requests.createPet, body),
    );
  }

  @Get(":id")
  get(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.get(requireSessionToken(request), parse(petId, id));
  }

  @Patch(":id")
  patch(
    @Req() request: Request,
    @Param("id") id: unknown,
    @Body() body: unknown,
  ) {
    return this.pets.patch(
      requireSessionToken(request),
      parse(petId, id),
      parse(requests.patchPet, body),
    );
  }

  @Delete(":id")
  @HttpCode(204)
  delete(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.delete(requireSessionToken(request), parse(petId, id));
  }
}
