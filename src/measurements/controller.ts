import {
  Controller,
  Inject,
  Body,
  Param,
  Query,
  Get,
  Post,
  Patch,
  Delete,
  HttpCode,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { petId } from "../pets/contracts.js";
import {
  createWeight,
  patchWeight,
  historyQuery,
  summaryQuery,
} from "./contracts.js";
import { WeightsService } from "./service.js";

@Controller("pets/:petId/weights")
export class WeightsController {
  constructor(
    @Inject(WeightsService) private readonly weights: WeightsService,
  ) {}
  @Get()
  history(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Query() query: unknown,
  ) {
    return this.weights.history(
      requireSessionToken(req),
      parse(petId, pet),
      parse(historyQuery, query).after,
    );
  }
  @Get("summary")
  summary(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Query() query: unknown,
  ) {
    return this.weights.summary(
      requireSessionToken(req),
      parse(petId, pet),
      parse(summaryQuery, query),
    );
  }
  @Post()
  create(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Body() body: unknown,
  ) {
    return this.weights.create(
      requireSessionToken(req),
      parse(petId, pet),
      parse(createWeight, body),
    );
  }
  @Patch(":id")
  update(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
    @Body() body: unknown,
  ) {
    return this.weights.update(
      requireSessionToken(req),
      parse(petId, pet),
      parse(petId, id),
      parse(patchWeight, body),
    );
  }
  @Delete(":id")
  @HttpCode(204)
  remove(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
  ) {
    return this.weights.remove(
      requireSessionToken(req),
      parse(petId, pet),
      parse(petId, id),
    );
  }
}
