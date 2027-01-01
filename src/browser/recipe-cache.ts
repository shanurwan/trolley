import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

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

export class FileRecipeCache implements RecipeCache {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async get(domain: string): Promise<StoreRecipe | undefined> {
    const all = await this.readAll();
    return all[domain.toLowerCase()];
  }

  async save(recipe: StoreRecipe): Promise<void> {
    const all = await this.readAll();
    all[recipe.domain.toLowerCase()] = recipe;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(all, null, 2), "utf8");
  }

  private async readAll(): Promise<Record<string, StoreRecipe>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return JSON.parse(raw) as Record<string, StoreRecipe>;
    } catch {
      return {};
    }
  }
}
