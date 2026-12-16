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
import { bearerToken } from "../auth/crypto.js";
import { petId, requests } from "../contracts.js";
import { PetsService } from "../pets/pets.js";
import { parse, unauthenticated } from "./error.js";
import { openapi } from "./openapi.js";

const ip = (req: Request) =>
  (req.ip ?? req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/u, "");
const token = (req: Request) => {
  const value = bearerToken(req.headers.authorization);
  if (!value) throw unauthenticated();
  return value;
};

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
    return this.auth.logout(token(request));
  }

  @Get("account")
  account(@Req() request: Request) {
    return this.auth.account(token(request));
  }

  @Post("auth/delete-challenge")
  deleteChallenge(@Req() request: Request) {
    return this.auth.deleteChallenge(token(request), ip(request));
  }

  @Delete("account")
  @HttpCode(204)
  deleteAccount(@Req() request: Request, @Body() body: unknown) {
    return this.auth.deleteAccount(
      token(request),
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
    return this.pets.list(token(request));
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    return this.pets.create(token(request), parse(requests.createPet, body));
  }

  @Get(":id")
  get(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.get(token(request), parse(petId, id));
  }

  @Patch(":id")
  patch(
    @Req() request: Request,
    @Param("id") id: unknown,
    @Body() body: unknown,
  ) {
    return this.pets.patch(
      token(request),
      parse(petId, id),
      parse(requests.patchPet, body),
    );
  }

  @Delete(":id")
  @HttpCode(204)
  delete(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.delete(token(request), parse(petId, id));
  }
}
