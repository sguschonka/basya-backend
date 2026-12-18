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
  Put,
  Query,
  Redirect,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { Avatars } from "../../attachments/avatars.js";
import { avatarQuery } from "../../attachments/controller.js";
import { ApiError, parse } from "../../http/error.js";
import { requireSessionToken } from "../../http/session-token.js";
import { petId } from "../../pets/contracts.js";
import { HealthScope } from "../scope.js";
import { createMedicalNote, patchMedicalNote } from "./contracts.js";
import {
  addMedicalNote,
  deleteMedicalNote,
  editMedicalNote,
  readMedicalNote,
} from "./notes.js";

@Controller("pets/:petId")
export class MedicalNotesController {
  constructor(
    @Inject(HealthScope) private readonly scope: HealthScope,
    @Inject(Avatars) private readonly photos: Avatars,
  ) {}

  @Post("medical-notes")
  create(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Body() body: unknown,
  ) {
    const input = parse(createMedicalNote, body);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => addMedicalNote(ctx, input),
    );
  }

  @Get("medical-notes/:id")
  read(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
  ) {
    const noteId = parse(petId, id);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      false,
      (ctx) => readMedicalNote(ctx, noteId),
    );
  }

  @Patch("medical-notes/:id")
  patch(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
    @Body() body: unknown,
  ) {
    const noteId = parse(petId, id);
    const input = parse(patchMedicalNote, body);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => editMedicalNote(ctx, noteId, input),
    );
  }

  @Delete("medical-notes/:id")
  @HttpCode(204)
  remove(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
  ) {
    const noteId = parse(petId, id);
    return this.scope.run(
      requireSessionToken(req),
      parse(petId, pet),
      true,
      (ctx) => deleteMedicalNote(ctx, noteId),
    );
  }

  @Get("medical-notes/:id/photo")
  @Redirect()
  async photo(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
    @Query() query: unknown,
  ) {
    const url = await this.photos.link(
      requireSessionToken(req),
      parse(petId, pet),
      parse(avatarQuery, query).size ?? "full",
      { kind: "medicalNote", id: parse(petId, id) },
    );
    return { url, statusCode: 302 };
  }

  @Put("medical-notes/:id/photo")
  upload(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
  ) {
    if (!Buffer.isBuffer(req.body))
      throw new ApiError(415, "AVATAR_MEDIA_TYPE");
    return this.photos.replace(
      requireSessionToken(req),
      parse(petId, pet),
      req.body,
      req.headers["content-type"]?.split(";")[0]?.toLowerCase() ?? "",
      { kind: "medicalNote", id: parse(petId, id) },
    );
  }

  @Delete("medical-notes/:id/photo")
  @HttpCode(204)
  clear(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Param("id") id: unknown,
  ) {
    return this.photos.clear(requireSessionToken(req), parse(petId, pet), {
      kind: "medicalNote",
      id: parse(petId, id),
    });
  }
}
