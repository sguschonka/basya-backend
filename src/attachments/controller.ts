import {
  Controller,
  Get,
  Put,
  Delete,
  Inject,
  Req,
  Param,
  Query,
  Redirect,
  HttpCode,
} from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { requireSessionToken } from "../http/session-token.js";
import { ApiError, parse } from "../http/error.js";
import { petId } from "../pets/contracts.js";
import { Avatars } from "./avatars.js";
export const avatarQuery = z.strictObject({
  size: z.enum(["full", "thumb"]).optional(),
});
@Controller("pets/:petId/avatar")
export class AvatarController {
  constructor(@Inject(Avatars) private readonly avatars: Avatars) {}
  @Get()
  @Redirect()
  async get(
    @Req() req: Request,
    @Param("petId") pet: unknown,
    @Query() query: unknown,
  ) {
    const url = await this.avatars.link(
      requireSessionToken(req),
      parse(petId, pet),
      parse(avatarQuery, query).size ?? "full",
    );
    return { url, statusCode: 302 };
  }
  @Put()
  replace(@Req() req: Request, @Param("petId") pet: unknown) {
    const token = requireSessionToken(req);
    if (!Buffer.isBuffer(req.body))
      throw new ApiError(415, "AVATAR_MEDIA_TYPE");
    return this.avatars.replace(
      token,
      parse(petId, pet),
      req.body,
      req.headers["content-type"]?.split(";")[0]?.toLowerCase() ?? "",
    );
  }
  @Delete()
  @HttpCode(204)
  clear(@Req() req: Request, @Param("petId") pet: unknown) {
    return this.avatars.clear(requireSessionToken(req), parse(petId, pet));
  }
}
