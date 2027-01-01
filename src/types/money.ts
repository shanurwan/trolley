import { z } from "zod";

declare const brand: unique symbol;
type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type Cents = Brand<number, "Cents">;
export type Millis = Brand<number, "Millis">;
export type TenantId = Brand<string, "TenantId">;
export type PurchaseId = Brand<string, "PurchaseId">;
export type QuoteId = Brand<string, "QuoteId">;
export type ApprovalId = Brand<string, "ApprovalId">;
export type AttemptId = Brand<string, "AttemptId">;
export type SessionId = Brand<string, "SessionId">;
export type WatchId = Brand<string, "WatchId">;

export function cents(value: number): Cents {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Cents must be a non-negative safe integer, got: ${value}`);
  }
  return value as Cents;
}

export function dollarsToCents(dollars: number): Cents {
  if (!Number.isFinite(dollars) || dollars < 0) {
    throw new RangeError(`Dollars must be a non-negative finite number, got: ${dollars}`);
  }
  return cents(Math.round(dollars * 100));
}

export function addCents(a: Cents, b: Cents): Cents {
  return cents((a as number) + (b as number));
}

export function subCents(a: Cents, b: Cents): Cents {
  const diff = (a as number) - (b as number);
  if (diff < 0) {
    throw new RangeError(`Cents subtraction underflow: ${a} - ${b}`);
  }
  return cents(diff);
}

const ZERO_DECIMAL_CURRENCIES = new Set(["JPY", "KRW", "VND"]);

export function isZeroDecimalCurrency(currency: string): boolean {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase());
}

export function formatCents(amount: Cents, currency = "USD"): string {
  const code = currency.toUpperCase();
  if (isZeroDecimalCurrency(code)) {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).format(amount as number);
  }
  const value = (amount as number) / 100;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: code,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function millis(value: number): Millis {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Millis must be a non-negative safe integer, got: ${value}`);
  }
  return value as Millis;
}

export function secondsToMillis(seconds: number): Millis {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`Seconds must be a non-negative finite number, got: ${seconds}`);
  }
  return millis(Math.round(seconds * 1000));
}

export const tenantId = (id: string): TenantId => id as TenantId;
export const purchaseId = (id: string): PurchaseId => id as PurchaseId;
export const quoteId = (id: string): QuoteId => id as QuoteId;
export const approvalId = (id: string): ApprovalId => id as ApprovalId;
export const attemptId = (id: string): AttemptId => id as AttemptId;
export const sessionId = (id: string): SessionId => id as SessionId;
export const watchId = (id: string): WatchId => id as WatchId;

export const CentsSchema = z.number().int().nonnegative().transform(cents);
export const MillisSchema = z.number().int().nonnegative().transform(millis);
