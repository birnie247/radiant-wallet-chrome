const STEPS = ["Who", "How much", "Review"];

/** Where a payment being made has got to. */
export default function StepMarker({ step }: { step: 1 | 2 | 3 }) {
  return (
    <ol className="steps" aria-label={`Step ${step} of 3`}>
      {STEPS.map((name, i) => (
        <li key={name} className={i < step ? "reached" : undefined} aria-current={i + 1 === step ? "step" : undefined}>
          {name}
        </li>
      ))}
    </ol>
  );
}
