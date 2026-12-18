import { healthSummary } from "./summary.js";
import { courses, course, createCourse, stopCourse } from "./treatments.js";
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Patch,
  Inject,
  Req,
  Param,
  Query,
  Body,
  Redirect,
  HttpCode,
} from "@nestjs/common";
import type { Request } from "express";
import { requireSessionToken } from "../http/session-token.js";
import { ApiError, parse } from "../http/error.js";
import { petId } from "../pets/contracts.js";
import { Avatars } from "../attachments/avatars.js";
import { avatarQuery } from "../attachments/controller.js";
import { HealthScope } from "./scope.js";
import { historyQuery } from "./history/contracts.js";
import { readHealthHistory } from "./history/read.js";
import * as schema from "./contracts.js";
import { vaccines, saveVaccine, deleteVaccine } from "./vaccinations.js";

@Controller("pets/:petId")
export class HealthController {
  constructor(
    @Inject(HealthScope) private readonly scope: HealthScope,
    @Inject(Avatars) private readonly images: Avatars,
  ) {}
  @Get("vaccinations")
  list(@Req() req: Request, @Param("petId") pet: string) {
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      false,
      vaccines,
    );
  }
  @Post("vaccinations")
  add(@Req() req: Request, @Param("petId") pet: string, @Body() body: unknown) {
    const input = parse(schema.vaccineCreate, body);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => saveVaccine(ctx, input.id, input),
    );
  }
  @Patch("vaccinations/:id")
  edit(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const input = parse(schema.vaccineEdit, body);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => saveVaccine(ctx, parse(petId, id), input),
    );
  }
  @Delete("vaccinations/:id")
  @HttpCode(204)
  remove(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
  ) {
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => deleteVaccine(ctx, parse(petId, id)),
    );
  }
  @Put("vaccinations/:id/photo")
  upload(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
  ) {
    if (!Buffer.isBuffer(req.body))
      throw new ApiError(415, "AVATAR_MEDIA_TYPE");
    return this.images.replace(
      requireSessionToken(req),
      parse(petId, pet),
      req.body,
      req.headers["content-type"]?.split(";")[0]?.toLowerCase() ?? "",
      { kind: "vaccination", id: parse(petId, id) },
    );
  }
  @Get("vaccinations/:id/photo")
  @Redirect()
  async photo(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
    @Query() query: unknown,
  ) {
    const url = await this.images.link(
      requireSessionToken(req),
      parse(petId, pet),
      parse(avatarQuery, query).size ?? "full",
      { kind: "vaccination", id: parse(petId, id) },
    );
    return { url, statusCode: 302 };
  }
  @Delete("vaccinations/:id/photo")
  @HttpCode(204)
  clear(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
  ) {
    return this.images.clear(requireSessionToken(req), parse(petId, pet), {
      kind: "vaccination",
      id: parse(petId, id),
    });
  }

  @Get("treatments")
  treatments(@Req() req: Request, @Param("petId") pet: string) {
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      false,
      (ctx) => courses(ctx),
    );
  }
  @Get("treatments/:id")
  treatment(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
  ) {
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      false,
      (ctx) => course(ctx, parse(petId, id)),
    );
  }
  @Post("treatments")
  create(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Body() body: unknown,
  ) {
    const input = parse(schema.treatmentCreate, body);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => createCourse(ctx, input),
    );
  }
  @Post("treatments/:id/stop")
  @HttpCode(200)
  stop(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Param("id") id: string,
  ) {
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => stopCourse(ctx, parse(petId, id)),
    );
  }

  @Get("health/history")
  history(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Query() query: unknown,
  ) {
    const input = parse(historyQuery, query);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      false,
      (ctx) => readHealthHistory(ctx, input),
    );
  }

  @Get("health/summary")
  summary(
    @Req() req: Request,
    @Param("petId") pet: string,
    @Query() query: unknown,
  ) {
    const token = requireSessionToken(req);
    const { timeZone } = parse(schema.summaryQuery, query);
    return this.scope.run(token, parse(petId, pet), false, (ctx) =>
      healthSummary(ctx, timeZone),
    );
  }
}
