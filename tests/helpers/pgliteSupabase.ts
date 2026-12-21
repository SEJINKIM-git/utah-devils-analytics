/**
 * 테스트용: supabase-js의 질의 빌더 중 업로드 API가 쓰는 부분만 PGlite 위에 흉내 낸다.
 * 이렇게 하면 실제 API 핸들러를 운영 스키마 복제본에 그대로 돌려 볼 수 있다.
 */
import type { PGlite } from "@electric-sql/pglite";

type Result = { data: unknown; error: { code?: string; message: string } | null };

const quote = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

const columnTypes = new WeakMap<PGlite, Map<string, Map<string, string>>>();

async function typesOf(db: PGlite, table: string) {
  if (!columnTypes.has(db)) columnTypes.set(db, new Map());
  const cache = columnTypes.get(db)!;
  if (!cache.has(table)) {
    const { rows } = await db.query<{ column_name: string; data_type: string }>(
      "select column_name, data_type from information_schema.columns where table_schema = 'public' and table_name = $1",
      [table]
    );
    cache.set(table, new Map(rows.map((row) => [row.column_name, row.data_type])));
  }
  return cache.get(table)!;
}

/** 스키마를 바꾼 뒤(테이블 삭제 등) 열 정보 캐시를 비운다 */
export function resetPgliteSupabaseCache(db: PGlite) {
  columnTypes.delete(db);
}

class Builder implements PromiseLike<Result> {
  private op: "select" | "insert" | "update" | "delete" = "select";
  private columns = "*";
  private returning = false;
  private wheres: string[] = [];
  private params: unknown[] = [];
  private orderBy: string | null = null;
  private limitCount: number | null = null;
  private offsetCount: number | null = null;
  private payload: Record<string, unknown> | Record<string, unknown>[] | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";

  constructor(private db: PGlite, private table: string) {}

  private param(value: unknown) {
    this.params.push(value);
    return `$${this.params.length}`;
  }

  select(columns = "*") {
    if (this.op !== "select") this.returning = true;
    this.columns = columns;
    return this;
  }
  insert(payload: Record<string, unknown> | Record<string, unknown>[]) { this.op = "insert"; this.payload = payload; return this; }
  update(payload: Record<string, unknown>) { this.op = "update"; this.payload = payload; return this; }
  delete() { this.op = "delete"; return this; }

  eq(column: string, value: unknown) { this.wheres.push(`${quote(column)} = ${this.param(value)}`); return this; }
  gte(column: string, value: unknown) { this.wheres.push(`${quote(column)} >= ${this.param(value)}`); return this; }
  like(column: string, pattern: string) { this.wheres.push(`${quote(column)} like ${this.param(pattern)}`); return this; }
  is(column: string, value: null) {
    if (value !== null) throw new Error("is()는 null만 지원");
    this.wheres.push(`${quote(column)} is null`);
    return this;
  }
  in(column: string, values: unknown[]) {
    if (values.length === 0) this.wheres.push("false");
    else this.wheres.push(`${quote(column)} in (${values.map((v) => this.param(v)).join(", ")})`);
    return this;
  }
  order(column: string, options: { ascending?: boolean } = {}) {
    this.orderBy = `${quote(column)} ${options.ascending === false ? "desc" : "asc"}`;
    return this;
  }
  limit(count: number) { this.limitCount = count; return this; }
  range(from: number, to: number) { this.offsetCount = from; this.limitCount = to - from + 1; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybeSingle"; return this; }

  private selectList() {
    return this.columns === "*" ? "*" : this.columns.split(",").map((c) => quote(c.trim())).join(", ");
  }

  private async run(): Promise<Result> {
    const where = this.wheres.length > 0 ? ` where ${this.wheres.join(" and ")}` : "";
    const types = await typesOf(this.db, this.table);
    const encode = (column: string, value: unknown) =>
      value !== null && typeof value === "object" && /json/.test(types.get(column) ?? "") ? JSON.stringify(value) : value;
    let text: string;

    if (this.op === "select") {
      text = `select ${this.selectList()} from ${quote(this.table)}${where}`;
      if (this.orderBy) text += ` order by ${this.orderBy}`;
      if (this.limitCount !== null) text += ` limit ${this.limitCount}`;
      if (this.offsetCount !== null) text += ` offset ${this.offsetCount}`;
    } else if (this.op === "insert") {
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload!];
      const columns = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
      const values = rows.map(
        (row) => `(${columns.map((c) => (c in row && row[c] !== undefined ? this.param(encode(c, row[c])) : "default")).join(", ")})`
      );
      text = `insert into ${quote(this.table)} (${columns.map(quote).join(", ")}) values ${values.join(", ")}`;
      if (this.returning) text += ` returning ${this.selectList()}`;
    } else if (this.op === "update") {
      const sets = Object.entries(this.payload as Record<string, unknown>).map(
        ([column, value]) => `${quote(column)} = ${this.param(encode(column, value))}`
      );
      text = `update ${quote(this.table)} set ${sets.join(", ")}${where}`;
      if (this.returning) text += ` returning ${this.selectList()}`;
    } else {
      if (!where) throw new Error("조건 없는 delete는 지원하지 않는다");
      text = `delete from ${quote(this.table)}${where}`;
    }

    try {
      const { rows } = await this.db.query(text, this.params);
      if (this.mode === "many") return { data: this.op === "select" || this.returning ? rows : null, error: null };
      if (rows.length === 1) return { data: rows[0], error: null };
      if (rows.length === 0 && this.mode === "maybeSingle") return { data: null, error: null };
      return { data: null, error: { code: "PGRST116", message: `행이 ${rows.length}개` } };
    } catch (error) {
      const e = error as { code?: string; message?: string };
      return { data: null, error: { code: e.code, message: e.message ?? String(error) } };
    }
  }

  then<A = Result, B = never>(
    onfulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return this.run().then(onfulfilled, onrejected);
  }
}

export function createPgliteSupabase(getDb: () => PGlite) {
  return { from: (table: string) => new Builder(getDb(), table) };
}
