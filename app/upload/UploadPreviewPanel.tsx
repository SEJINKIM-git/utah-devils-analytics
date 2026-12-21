"use client";

import { AlertTriangle, Loader2, Save } from "lucide-react";
import type { Lang } from "@/lib/translations";
import type { SeasonRowCounts, UploadPreview } from "@/lib/upload/ledger";

const TEXT = {
  title: { ko: "저장 전 확인", en: "Check before saving" },
  subtitle: { ko: "아직 저장하지 않았습니다. 아래 내용이 맞으면 저장하세요.", en: "Nothing is saved yet. Save if this looks right." },
  noChange: { ko: "바뀌는 기록이 없습니다.", en: "No records will change." },
  season: { ko: "시즌", en: "Season" },
  kind: { ko: "구분", en: "Type" },
  batting: { ko: "타자 기록", en: "Batting" },
  pitching: { ko: "투수 기록", en: "Pitching" },
  added: { ko: "추가", en: "Added" },
  replaced: { ko: "교체", en: "Replaced" },
  deleted: { ko: "삭제", en: "Deleted" },
  rows: { ko: "행", en: " rows" },
  newPlayers: { ko: "새로 만들어지는 선수", en: "New players" },
  numberConflicts: { ko: "같은 배번인데 이름이 다른 선수", en: "Same number, different name" },
  numberConflictNote: { ko: "기존 선수는 그대로 두고 새 선수로 등록합니다.", en: "The existing player is kept; a new player is created." },
  sameNames: { ko: "같은 이름의 선수가 이미 있음", en: "Players with the same name" },
  losing: { ko: "파일에 없어서 기록이 사라지는 선수", en: "Players whose records disappear (not in the file)" },
  newGames: { ko: "새로 만들어지는 경기", en: "New games" },
  warnings: { ko: "파일에서 확인이 필요한 항목", en: "Items to check in the file" },
  existing: { ko: "기존", en: "existing" },
  save: { ko: "저장", en: "Save" },
  saving: { ko: "저장 중...", en: "Saving..." },
  cancel: { ko: "취소", en: "Cancel" },
  needCheck: { ko: "삭제를 확인해야 저장할 수 있습니다.", en: "Confirm the deletion to enable saving." },
} as const;

type Props = {
  preview: UploadPreview;
  warnings: string[];
  lang: Lang;
  confirmed: boolean;
  onConfirmChange: (checked: boolean) => void;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
};

export function gameRowDeletionLabel(preview: UploadPreview, lang: Lang) {
  const { rows, players } = preview.gameRowsDeleted;
  return lang === "ko"
    ? `경기별 기록 ${rows}행이 삭제됩니다 (선수 ${players}명). 삭제된 기록은 이 화면에서 되돌릴 수 없습니다.`
    : `${rows} per-game rows will be deleted (${players} players). This cannot be undone from this screen.`;
}

export default function UploadPreviewPanel({ preview, warnings, lang, confirmed, onConfirmChange, saving, onSave, onCancel }: Props) {
  const tr = (key: keyof typeof TEXT) => TEXT[key][lang];
  const needsConfirm = preview.gameRowsDeleted.rows > 0;
  const canSave = !saving && (!needsConfirm || confirmed);
  const rows: { kind: string; counts: SeasonRowCounts }[] = [
    ...preview.batting.map((counts) => ({ kind: tr("batting"), counts })),
    ...preview.pitching.map((counts) => ({ kind: tr("pitching"), counts })),
  ].sort((a, b) => a.counts.season.localeCompare(b.counts.season));
  const label = (number: number | null, name: string) => `#${number ?? "?"} ${name}`;

  return (
    <section className="upload-preview" aria-labelledby="upload-preview-title" data-testid="upload-preview">
      <h2 id="upload-preview-title" className="upload-preview-title">{tr("title")}</h2>
      <p className="upload-preview-sub">{tr("subtitle")}</p>

      {rows.length === 0 ? (
        <p className="upload-preview-sub">{tr("noChange")}</p>
      ) : (
        <div className="upload-preview-table-wrap">
          <table className="upload-preview-table">
            <thead>
              <tr>
                <th scope="col">{tr("season")}</th>
                <th scope="col">{tr("kind")}</th>
                <th scope="col" className="num">{tr("added")}</th>
                <th scope="col" className="num">{tr("replaced")}</th>
                <th scope="col" className="num">{tr("deleted")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ kind, counts }) => (
                <tr key={`${counts.season}-${kind}`}>
                  <td>{counts.season || "-"}</td>
                  <td>{kind}</td>
                  <td className="num">{counts.added}</td>
                  <td className="num">{counts.replaced}</td>
                  <td className={counts.deleted > 0 ? "num upload-preview-danger" : "num"} data-testid="preview-deleted">
                    {counts.deleted}
                    {counts.deleted > 0 ? tr("rows") : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {preview.playersLosingRecords.length > 0 && (
        <PreviewList title={tr("losing")} tone="danger"
          items={preview.playersLosingRecords.map((p) =>
            `${label(p.number, p.name)} · ${p.season} · ${[p.batting ? `${tr("batting")} ${p.batting}` : "", p.pitching ? `${tr("pitching")} ${p.pitching}` : ""].filter(Boolean).join(", ")}`)} />
      )}
      {preview.newPlayers.length > 0 && (
        <PreviewList title={tr("newPlayers")} items={preview.newPlayers.map((p) => label(p.number, p.name))} />
      )}
      {preview.numberConflicts.length > 0 && (
        <PreviewList title={tr("numberConflicts")} note={tr("numberConflictNote")} tone="warning"
          items={preview.numberConflicts.map((c) => `${label(c.number, c.name)} ← ${tr("existing")}: ${c.existingNames.join(", ")}`)} />
      )}
      {preview.sameNames.length > 0 && (
        <PreviewList title={tr("sameNames")} tone="warning"
          items={preview.sameNames.map((c) => `${label(c.number, c.name)} ← ${tr("existing")}: ${c.existing.join(", ")}`)} />
      )}
      {preview.newGames.length > 0 && (
        <PreviewList title={tr("newGames")} items={preview.newGames.map((g) => `${g.date} vs ${g.opponent}`)} />
      )}
      {warnings.length > 0 && <PreviewList title={tr("warnings")} tone="warning" items={warnings} />}

      {needsConfirm && (
        <label className="upload-preview-confirm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => onConfirmChange(event.target.checked)}
            data-testid="confirm-game-row-deletion"
          />
          <AlertTriangle size={18} aria-hidden="true" />
          <span>{gameRowDeletionLabel(preview, lang)}</span>
        </label>
      )}

      <div className="upload-preview-actions">
        <button type="button" className="upload-preview-save" onClick={onSave} disabled={!canSave} data-testid="upload-save">
          {saving ? <Loader2 size={18} className="upload-preview-spin" aria-hidden="true" /> : <Save size={18} aria-hidden="true" />}
          {saving ? tr("saving") : tr("save")}
        </button>
        <button type="button" className="upload-preview-cancel" onClick={onCancel} disabled={saving}>{tr("cancel")}</button>
        {needsConfirm && !confirmed && <span className="upload-preview-hint" role="status">{tr("needCheck")}</span>}
      </div>
    </section>
  );
}

function PreviewList({ title, items, note, tone }: { title: string; items: string[]; note?: string; tone?: "warning" | "danger" }) {
  return (
    <details className={`upload-preview-list${tone ? ` upload-preview-list-${tone}` : ""}`} open={tone === "danger"}>
      <summary>
        {title} <span className="num">{items.length}</span>
      </summary>
      {note && <p className="upload-preview-sub">{note}</p>}
      <ul>
        {items.map((item, index) => <li key={index}>{item}</li>)}
      </ul>
    </details>
  );
}
