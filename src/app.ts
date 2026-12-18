import "reflect-metadata";
import { MedicalNotesController } from "./health/medical-notes/controller.js";
import { HealthScope } from "./health/scope.js";
import { HealthController } from "./health/controller.js";
import { AvatarController } from "./attachments/controller.js";
import { Avatars } from "./attachments/avatars.js";
import type { AvatarStore } from "./attachments/storage.js";
import { WeightsController } from "./measurements/controller.js";
import { WeightsService } from "./measurements/service.js";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import {
  ExpressAdapter,
  NestExpressApplication,
} from "@nestjs/platform-express";
import { NextFunction, Request, Response } from "express";
import { AuthOptions, AuthService } from "./auth/auth.js";
import { AccountController } from "./auth/controller.js";
import { CareController } from "./care/controller.js";
import { CareService } from "./care/care.js";
import { careClock, CareClock } from "./care/clock.js";
import { CareTemplatesController } from "./care/templates/controller.js";
import { Database } from "./database/database.js";
import { PublicErrorFilter } from "./http/error.js";
import { SystemController } from "./http/system-controller.js";
import { PetsController } from "./pets/controller.js";
import { PetsService } from "./pets/pets.js";
import { PushSubscriptionsService } from "./push/application/push-subscriptions.js";
import { PushController } from "./push/controller.js";

export interface AppOptions extends AuthOptions {
  avatarStore?: AvatarStore;
  databaseUrl: string;
  proxy?: string;
  careClock?: CareClock;
  pushPublicKey?: string | null;
}

export async function createApp(options: AppOptions) {
  const database = new Database(options.databaseUrl);
  try {
    await database.pool.query("SELECT id FROM accounts LIMIT 0");
    await database.pool.query("SELECT id FROM care_schedules LIMIT 0");
    await database.pool.query("SELECT id FROM care_occurrences LIMIT 0");
    await database.pool.query("SELECT id FROM care_push_subscriptions LIMIT 0");
    await database.pool.query("SELECT id FROM pet_weights LIMIT 0");
    await database.pool.query(
      "SELECT avatar_version,breed,sex,archived_at FROM pets LIMIT 0",
    );
    await database.pool.query(
      "SELECT v.id,n.occurred_on,n.avatar_version,n.photo_revision,x.id " +
        "FROM vaccinations v,treatments t,treatment_medications m,medical_notes n,medical_note_tombstones x LIMIT 0",
    );
    const auth = new AuthService(database, options);
    @Module({
      controllers: [
        SystemController,
        AccountController,
        PetsController,
        AvatarController,
        HealthController,
        MedicalNotesController,
        WeightsController,
        CareController,
        CareTemplatesController,
        PushController,
      ],
      providers: [
        {
          provide: HealthScope,
          useFactory: () =>
            new HealthScope(auth, options.careClock ?? careClock),
        },
        {
          provide: Avatars,
          useFactory: () => new Avatars(auth, options.avatarStore),
        },
        {
          provide: WeightsService,
          useFactory: () =>
            new WeightsService(auth, options.careClock ?? careClock),
        },
        { provide: Database, useValue: database },
        { provide: AuthService, useValue: auth },
        {
          provide: PushSubscriptionsService,
          useFactory: (auth: AuthService) =>
            new PushSubscriptionsService(auth, options.pushPublicKey ?? null),
          inject: [AuthService],
        },
        {
          provide: CareService,
          useFactory: () =>
            new CareService(auth, options.careClock ?? careClock),
        },
        {
          provide: PetsService,
          useFactory: () =>
            new PetsService(auth, options.careClock ?? careClock),
        },
      ],
    })
    class AppModule {}

    const adapter = new ExpressAdapter();
    adapter.getInstance().disable("x-powered-by");
    const proxy = options.proxy?.replace(/^::ffff:/u, "");
    if (proxy) {
      adapter
        .getInstance()
        .set(
          "trust proxy",
          (address: string, hop: number) =>
            hop === 0 && address.replace(/^::ffff:/u, "") === proxy,
        );
    }
    const app = await NestFactory.create<NestExpressApplication>(
      AppModule,
      adapter,
      {
        bodyParser: false,
        logger: false,
        abortOnError: false,
      },
    );
    app.setGlobalPrefix("api/v1");
    app.use((_req: Request, res: Response, next: NextFunction) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      next();
    });
    app.useBodyParser("raw", {
      limit: 5 * 1024 * 1024,
      inflate: false,
      type: (req) =>
        req.method === "PUT" &&
        /^\/api\/v1\/pets\/[^/]+\/(?:avatar|(?:vaccinations|medical-notes)\/[^/]+\/photo)\/?$/u.test(
          (req.url ?? "").split("?")[0] ?? "",
        ) &&
        /^image\/(jpeg|png|webp)(;|$)/iu.test(
          req.headers["content-type"] ?? "",
        ),
    });
    app.useBodyParser("json", { limit: 16 * 1024, inflate: false });
    app.use(
      (error: unknown, _req: Request, res: Response, next: NextFunction) => {
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 413 || status === 415 || status === 400) {
          const code =
            status === 413
              ? "BODY_TOO_LARGE"
              : status === 415
                ? "UNSUPPORTED_ENCODING"
                : "INVALID_INPUT";
          res.status(status).json({ code });
          return;
        }
        if (error) {
          res.status(500).json({ code: "INTERNAL_ERROR" });
          return;
        }
        next();
      },
    );
    app.useGlobalFilters(new PublicErrorFilter());
    return app;
  } catch (error) {
    await database.close();
    throw error;
  }
}
