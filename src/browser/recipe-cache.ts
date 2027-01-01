import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";

const StoreRecipeSchema = z.object({
  domain: z.string().min(1),
  platform: z.enum(["shopify", "woocommerce", "bigcommerce", "unknown"]),
  addToCartSelector: z.string().optional(),
  checkoutSelector: z.string().optional(),
  popupDismissSelector: z.string().optional(),
  guestEscapeSelector: z.string().optional(),
  updatedAt: z.string(),
  successCount: z.number().int().nonnegative(),
});

const RecipeMapSchema = z.record(z.string(), StoreRecipeSchema);

export interface StoreRecipe {
  readonly domain: string;
  readonly platform: "shopify" | "woocommerce" | "bigcommerce" | "unknown";
  readonly addToCartSelector?: string;
  readonly checkoutSelector?: string;
  readonly popupDismissSelector?: string;
  readonly guestEscapeSelector?: string;
  readonly updatedAt: string;
  readonly successCount: number;
}

export interface RecipeCache {
  get(domain: string): Promise<StoreRecipe | undefined>;
  save(recipe: StoreRecipe): Promise<void>;
}

export class MemoryRecipeCache implements RecipeCache {
  private readonly store = new Map<string, StoreRecipe>();

  async get(domain: string): Promise<StoreRecipe | undefined> {
    return this.store.get(domain.toLowerCase());
  }

  async save(recipe: StoreRecipe): Promise<void> {
    this.store.set(recipe.domain.toLowerCase(), recipe);
  }
}

/**
 * Atomic file-backed recipe cache (temp file + rename, Zod validated on read).
 */
export class FileRecipeCache implements RecipeCache {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async get(domain: string): Promise<StoreRecipe | undefined> {
    const all = await this.readAll();
    return all[domain.toLowerCase()];
  }

  async save(recipe: StoreRecipe): Promise<void> {
    const validated = StoreRecipeSchema.parse(recipe) as StoreRecipe;
    const task = this.writeQueue.then(async () => {
      const all = await this.readAll();
      all[validated.domain.toLowerCase()] = validated;
      await mkdir(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, JSON.stringify(all, null, 2), "utf8");
        await rename(tmpPath, this.filePath);
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      }
    });
    this.writeQueue = task.catch(() => {});
    await task;
  }

  private async readAll(): Promise<Record<string, StoreRecipe>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      const checked = RecipeMapSchema.safeParse(parsed);
      return checked.success ? (checked.data as Record<string, StoreRecipe>) : {};
    } catch {
      return {};
    }
  }
}
