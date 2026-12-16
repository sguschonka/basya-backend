import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import { Request } from "express";
import { petId } from "../pets/contracts.js";
import { parse } from "../http/error.js";
import { requireSessionToken } from "../http/session-token.js";
import { CareService } from "./care.js";
import { careRequests } from "./contracts.js";

@Controller("pets/:petId/care")
export class CareController {
  constructor(@Inject(CareService) private readonly care: CareService) {}

  @Get("schedules")
  schedules(@Req() request: Request, @Param("petId") id: unknown) {
    return this.care.schedules(requireSessionToken(request), parse(petId, id));
  }

  @Post("schedules")
  create(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Body() body: unknown,
  ) {
    return this.care.create(
      requireSessionToken(request),
      parse(petId, id),
      parse(careRequests.create, body),
    );
  }

  @Put("schedules/:scheduleId")
  edit(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Param("scheduleId") scheduleId: unknown,
    @Body() body: unknown,
  ) {
    return this.care.edit(
      requireSessionToken(request),
      parse(petId, id),
      parse(petId, scheduleId),
      parse(careRequests.edit, body),
    );
  }

  @Post("schedules/:scheduleId/cancel")
  @HttpCode(200)
  cancel(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Param("scheduleId") scheduleId: unknown,
    @Body() body: unknown,
  ) {
    const input = parse(careRequests.cancel, body);
    return this.care.cancel(
      requireSessionToken(request),
      parse(petId, id),
      parse(petId, scheduleId),
      input.expectedVersion,
    );
  }

  @Get("occurrences")
  calendar(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Query() query: unknown,
  ) {
    return this.care.calendar(
      requireSessionToken(request),
      parse(petId, id),
      parse(careRequests.calendar, query),
    );
  }

  @Put("occurrences/:occurrenceId/outcome")
  outcome(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Param("occurrenceId") occurrenceId: unknown,
    @Body() body: unknown,
  ) {
    return this.care.outcome(
      requireSessionToken(request),
      parse(petId, id),
      parse(petId, occurrenceId),
      parse(careRequests.outcome, body).status,
    );
  }

  @Get("today")
  today(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Query() query: unknown,
  ) {
    return this.care.today(
      requireSessionToken(request),
      parse(petId, id),
      parse(careRequests.today, query).timeZone,
    );
  }

  @Post("occurrences/:occurrenceId/actions")
  @HttpCode(200)
  action(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Param("occurrenceId") occurrenceId: unknown,
    @Body() body: unknown,
  ) {
    return this.care.action(
      requireSessionToken(request),
      parse(petId, id),
      parse(petId, occurrenceId),
      parse(careRequests.action, body),
    );
  }

  @Get("occurrences/:occurrenceId/actions")
  actionHistory(
    @Req() request: Request,
    @Param("petId") id: unknown,
    @Param("occurrenceId") occurrenceId: unknown,
    @Query() query: unknown,
  ) {
    return this.care.actionHistory(
      requireSessionToken(request),
      parse(petId, id),
      parse(petId, occurrenceId),
      parse(careRequests.actionHistory, query).beforeRevision ?? null,
    );
  }
}
