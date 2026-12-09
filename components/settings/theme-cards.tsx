"use client";
/**
 * THE THEME PICKER (theme wave, 2026-11-04; grouped by mode, themes wave 2,
 * 2026-12-08): the themes in two groups, Dark and Light, then the dashed
 * "Import JSON" card, under a header that names the active theme and offers
 * "Export JSON". Imported themes sit in the group of their mode, marked
 * "custom".
 *
 * Each card previews its theme with literal colors (never the page's live
 * tokens): an "Aa ai" sample on the theme background (text + accent ink)
 * and six dots: surface, the three inks (bold, italic, code), success and
 * error. Picking a card only changes `appearance.theme`; overrides ride
 * along untouched, and the page re-themes at once. The chosen card carries a
 * check and an accent frame, and is scrolled into view when the picker opens.
 * Imports POST the file's JSON to /api/themes (the server validates; its
 * error shows in the import card). Export downloads the ACTIVE theme with
 * every override applied: re-importing it reproduces what is on screen.
 */

import { useEffect, useRef, useState } from "react";
import { CheckIcon, DownloadIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { exportThemeFile, groupThemesByMode, type AppearanceSettings, type Theme, type ThemeMode } from "@/src/core";

/** The selected card's frame: a 2px gap in the dialog surface, then a 1px
 *  ring in the theme accent (the check by the name does the rest). */
const SELECTED_FRAME = "shadow-[0_0_0_2px_var(--card),0_0_0_3px_var(--lh-accent)]";

/** The group order and headings. */
const GROUPS: ReadonlyArray<{ mode: ThemeMode; label: string }> = [
	{ mode: "dark", label: "Dark" },
	{ mode: "light", label: "Light" },
];

function Dot({ color, edge }: { color: string; edge?: string }) {
	return (
		<span
			aria-hidden
			className="size-2.5 rounded-full"
			style={{ background: color, ...(edge ? { border: `1px solid ${edge}` } : {}) }}
		/>
	);
}

/** The literal-color miniature: never reads the page tokens. */
function Preview({ theme }: { theme: Theme }) {
	const c = theme.colors;
	return (
		<span
			aria-hidden
			className="flex h-10 items-center justify-between rounded-md border px-2.5"
			style={{ background: c.background, borderColor: c.border }}
		>
			<span className="font-prose text-xl font-semibold" style={{ color: c.text }}>
				Aa <i className="font-normal" style={{ color: c.accent }}>ai</i>
			</span>
			<span className="flex gap-1">
				<Dot color={c.surface} edge={c.border} />
				<Dot color={c.bold} />
				<Dot color={c.italic} />
				<Dot color={c.code} />
				<Dot color={c.success} />
				<Dot color={c.error} />
			</span>
		</span>
	);
}

/** Save a JSON file through a transient object URL (browser + Electron). */
function downloadJson(filename: string, data: unknown) {
	const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, "\t")}\n`], { type: "application/json" }));
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

/** One theme card: the miniature and the name; imported themes also carry a
 *  "custom" badge and a remove button. */
function ThemeCard({
	theme,
	selected,
	onSelect,
	onRemove,
	buttonRef,
}: {
	theme: Theme;
	selected: boolean;
	onSelect: (id: string) => void;
	onRemove: (theme: Theme) => void;
	buttonRef?: React.Ref<HTMLButtonElement>;
}) {
	return (
		<div className="relative min-w-0">
			<button
				ref={buttonRef}
				type="button"
				data-testid={`theme-card-${theme.id}`}
				aria-pressed={selected}
				onClick={() => onSelect(theme.id)}
				className={cn(
					"flex w-full flex-col gap-2 rounded-lg border border-border bg-background p-2.5 text-left transition-colors",
					selected ? SELECTED_FRAME : "hover:border-muted-foreground/50",
				)}
			>
				<Preview theme={theme} />
				<span className={cn("flex items-center justify-between gap-2", !theme.builtin && "pr-6")}>
					<span className="flex min-w-0 items-center gap-1.5 font-prose text-base">
						{selected && <CheckIcon className="size-3.5 shrink-0" strokeWidth={2.5} />}
						<span className="truncate">{theme.name}</span>
					</span>
					{!theme.builtin && (
						<span className="shrink-0 rounded-sm border border-border px-1.5 font-ui text-xs uppercase tracking-wider text-muted-foreground">
							custom
						</span>
					)}
				</span>
			</button>
			{!theme.builtin && (
				<button
					type="button"
					aria-label={`Remove ${theme.name}`}
					data-testid={`theme-remove-${theme.id}`}
					onClick={() => onRemove(theme)}
					className="absolute right-2.5 bottom-2.5 flex size-5 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-error"
				>
					<Trash2Icon className="size-3.5" />
				</button>
			)}
		</div>
	);
}

/** The Theme row of Settings → Appearance (see the file header). */
export function ThemeCards({
	themes,
	active,
	appearance,
	onSelect,
	onRemoved,
	onImported,
}: {
	/** Presets, then customs (the provider's catalog). */
	themes: readonly Theme[];
	/** The active theme — its card is pressed. */
	active: Theme;
	/** The record delta — the export applies its overrides. */
	appearance: AppearanceSettings | undefined;
	onSelect: (id: string) => void;
	/** After a successful DELETE (the catalog must be re-read). */
	onRemoved: (theme: Theme) => void;
	/** After a successful import (the catalog must be re-read). */
	onImported: (theme: Theme) => void;
}) {
	const fileRef = useRef<HTMLInputElement>(null);
	const activeRef = useRef<HTMLButtonElement>(null);
	const [importError, setImportError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const groups = groupThemesByMode(themes);

	// The list is long: open it with the chosen theme in view (once).
	useEffect(() => {
		activeRef.current?.scrollIntoView?.({ block: "nearest" });
	}, []);

	const importFile = async (file: File) => {
		setImportError(null);
		let body: unknown;
		try {
			body = JSON.parse(await file.text());
		} catch {
			setImportError(`${file.name} is not valid JSON`);
			return;
		}
		setBusy(true);
		try {
			const res = await fetch("/api/themes", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			const out = (await res.json().catch(() => ({}))) as { theme?: Theme; error?: string };
			if (!res.ok || !out.theme) {
				setImportError(out.error ?? `import failed (${res.status})`);
				return;
			}
			onImported(out.theme);
		} catch {
			setImportError("import failed (network)");
		} finally {
			setBusy(false);
		}
	};

	const remove = async (theme: Theme) => {
		const res = await fetch(`/api/themes/${encodeURIComponent(theme.id)}`, { method: "DELETE" }).catch(() => null);
		if (res?.ok) onRemoved(theme);
	};

	return (
		<div data-testid="row-theme" className="flex flex-col gap-4 py-1">
			<div className="flex items-end justify-between gap-4">
				<span className="min-w-0">
					<span className="block font-prose text-(length:--lh-prose-size)">Theme</span>
					<span data-testid="theme-hint" className="block text-xs text-muted-foreground/70">
						{active.name} · {active.mode} · sets every color below
					</span>
				</span>
				<button
					type="button"
					data-testid="theme-export"
					onClick={() => downloadJson(`${active.id}.json`, exportThemeFile(active, appearance))}
					className="flex h-7 shrink-0 items-center gap-2 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground transition-colors hover:border-muted-foreground/50"
				>
					<DownloadIcon className="size-3.5" />
					Export JSON
				</button>
			</div>
			{GROUPS.map(({ mode, label }) => (
				<section key={mode} data-testid={`theme-group-${mode}`} aria-label={`${label} themes`} className="flex flex-col gap-2">
					<p className="text-xs uppercase tracking-widest text-muted-foreground">
						{label}{" "}
						<span className="normal-case tracking-normal text-muted-foreground/70">· {groups[mode].length} themes</span>
					</p>
					<div className="grid grid-cols-3 gap-3">
						{groups[mode].map((theme) => (
							<ThemeCard
								key={theme.id}
								theme={theme}
								selected={theme.id === active.id}
								onSelect={onSelect}
								onRemove={(t) => void remove(t)}
								buttonRef={theme.id === active.id ? activeRef : undefined}
							/>
						))}
					</div>
				</section>
			))}
			<button
				type="button"
				data-testid="theme-import"
				disabled={busy}
				onClick={() => fileRef.current?.click()}
				className="flex min-h-12 items-center justify-center gap-2 rounded-lg border border-dashed border-muted-foreground/50 p-3 text-center font-ui text-xs text-muted-foreground transition-colors hover:text-foreground"
			>
				<UploadIcon className="size-4" />
				<span>Import JSON</span>
				{importError ? (
					<span data-testid="theme-import-error" className="text-error">{importError}</span>
				) : (
					<span className="text-muted-foreground/70">name · mode · colors</span>
				)}
			</button>
			<input
				ref={fileRef}
				type="file"
				accept=".json,application/json"
				hidden
				data-testid="theme-import-file"
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = ""; // the same file can be picked again
					if (file) void importFile(file);
				}}
			/>
		</div>
	);
}
