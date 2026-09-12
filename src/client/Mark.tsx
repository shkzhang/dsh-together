/**
 * Inline brand mark shared by the Harness selector and the answer badge. The
 * icon module authors SVG markup, and this component is the one place that
 * injects it, so every mark keeps the fills its brand sheet specifies.
 * @module dsh-federated-harness/client/Mark
 */

/**
 * Render one inline brand mark.
 * @param props - SVG markup and the class the owning surface sizes it with.
 * @returns the mark element.
 */
export function Mark({ svg, className }: { svg: string; className?: string | undefined }) {
  return <span className={className} aria-hidden dangerouslySetInnerHTML={{ __html: svg }} />
}
