import { z } from "zod";

const careTemplate = z.strictObject({
  id: z
    .string()
    .max(64)
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
  version: z.number().int().positive(),
  title: z.string().trim().min(1).max(100),
  kind: z.enum(["feeding", "care", "appointment"]),
});

export const careTemplateList = z.strictObject({
  templates: z.array(careTemplate),
});

// Version describes the draft's copy, not the schedule. A new version
// cannot change a previously saved schedule.
export const starterCareTemplates = [
  { id: "feeding", version: 1, title: "Кормление", kind: "feeding" },
  { id: "coat-brushing", version: 1, title: "Вычёсывание", kind: "care" },
  { id: "litter-box", version: 1, title: "Уборка лотка", kind: "care" },
  {
    id: "vet-visit",
    version: 1,
    title: "Визит к ветеринару",
    kind: "appointment",
  },
] as const satisfies readonly z.infer<typeof careTemplate>[];
