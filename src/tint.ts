import type { SurfaceDrawProps } from '@companion-surface/base'

/** A lookup table per colour channel. Null draws images as they are */
export type Tint = [r: Uint8Array, g: Uint8Array, b: Uint8Array] | null

/**
 * Reads a tint such as "#ffb86e": how much of each channel to keep, ff being all of it.
 * Anything else is no tint, so a missing variable leaves the colours alone.
 */
export function parseTint(value: unknown): Tint {
	const match = typeof value === 'string' ? /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim()) : null
	if (!match) return null

	const [r, g, b] = match.slice(1).map((hex) => parseInt(hex, 16))
	if (r === 255 && g === 255 && b === 255) return null

	return [createLut(r), createLut(g), createLut(b)]
}

function createLut(keep: number): Uint8Array {
	return Uint8Array.from({ length: 256 }, (_, v) => Math.round((v * keep) / 255))
}

/** Tints an rgb image. Returns a copy, as the original is needed again when the tint changes */
export function tintImage(image: Uint8Array, tint: Tint): Uint8Array {
	if (!tint) return image

	const [r, g, b] = tint
	const tinted = new Uint8Array(image.length)
	for (let i = 0; i + 2 < image.length; i += 3) {
		tinted[i] = r[image[i]]
		tinted[i + 1] = g[image[i + 1]]
		tinted[i + 2] = b[image[i + 2]]
	}
	return tinted
}

type DrawFn = (signal: AbortSignal, drawProps: SurfaceDrawProps) => Promise<void>

/**
 * Draws tinted images, and draws them again when the tint changes. The host does not redraw for that, so the last
 * untinted draw of each control is kept here.
 *
 * The host knows nothing about these redraws, so its own ordering does not cover them:
 * - writes to one control run one after another, and a redraw picks its image when it starts. An old image can't
 *   land on top of a newer one.
 * - `forget` must finish before anything else takes over the screen, so no redraw lands on top of that.
 */
export class TintedDraws {
	readonly #draw: DrawFn

	#tintValue: unknown
	#tint: Tint = null

	readonly #lastDraws = new Map<string, SurfaceDrawProps>()
	readonly #writes = new Map<string, Promise<void>>()
	readonly #waitingRedraws = new Set<string>()
	#redraws = new AbortController()

	constructor(draw: DrawFn) {
		this.#draw = draw
	}

	async draw(signal: AbortSignal, drawProps: SurfaceDrawProps): Promise<void> {
		this.#lastDraws.set(drawProps.controlId, drawProps)
		await this.#enqueue(drawProps.controlId, async () => this.#drawTinted(signal, drawProps))
	}

	setTint(value: unknown): void {
		if (value === this.#tintValue) return
		this.#tintValue = value
		this.#tint = parseTint(value)

		for (const [controlId, { image }] of this.#lastDraws) {
			if (image) this.#redraw(controlId)
		}
	}

	/** Drops everything drawn so far, and resolves once nothing is being written any more */
	async forget(): Promise<void> {
		this.#lastDraws.clear()
		this.#waitingRedraws.clear()
		this.#redraws.abort()
		this.#redraws = new AbortController()
		await Promise.allSettled(this.#writes.values())
	}

	#redraw(controlId: string): void {
		// One that has not started yet will use the new tint anyway
		if (this.#waitingRedraws.has(controlId)) return
		this.#waitingRedraws.add(controlId)

		const { signal } = this.#redraws
		this.#enqueue(controlId, async () => {
			if (signal.aborted) return
			this.#waitingRedraws.delete(controlId)

			const latest = this.#lastDraws.get(controlId)
			if (latest) await this.#drawTinted(signal, latest)
		}).catch(() => null) // The draw logs its own failures, and an abort is expected
	}

	async #drawTinted(signal: AbortSignal, drawProps: SurfaceDrawProps): Promise<void> {
		if (signal.aborted) return
		await this.#draw(signal, {
			...drawProps,
			image: drawProps.image && tintImage(drawProps.image, this.#tint),
		})
	}

	async #enqueue(controlId: string, write: () => Promise<void>): Promise<void> {
		const previous = this.#writes.get(controlId) ?? Promise.resolve()
		const current = previous.catch(() => null).then(write)
		this.#writes.set(controlId, current)
		try {
			await current
		} finally {
			if (this.#writes.get(controlId) === current) this.#writes.delete(controlId)
		}
	}
}
