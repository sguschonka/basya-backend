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
import { parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { petId, petRequests } from "./contracts.js";
import { PetsService } from "./pets.js";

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
      parse(petRequests.createPet, body),
    );
  }

  @Get(":id/overview")
  overview(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.overview(requireSessionToken(request), parse(petId, id));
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
      parse(petRequests.patchPet, body),
    );
  }

  @Delete(":id")
  @HttpCode(204)
  delete(@Req() request: Request, @Param("id") id: unknown) {
    return this.pets.delete(requireSessionToken(request), parse(petId, id));
  }
}
