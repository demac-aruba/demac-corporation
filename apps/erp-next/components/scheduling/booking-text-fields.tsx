'use client';

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { OfficeAppointmentText } from '../../lib/office-booking-authority';
import styles from './live-appointment-create-drawer.module.css';

export type BookingTextDraft = {
  fields: OfficeAppointmentText;
  workText: OfficeAppointmentText;
  invalid: boolean;
};

// Keep typing local to these fields. The drawer reads a snapshot only on submit,
// so edits cannot restart an offer request or redraw the scheduling controls.
export function BookingTextFields({ ref, autoDescription, projectMode, projectSlots, defaultInstructions, documentNumber, specialBooking }: {
  ref: Ref<BookingTextDraft>;
  autoDescription: string;
  projectMode: boolean;
  projectSlots?: number;
  defaultInstructions: string;
  documentNumber?: string;
  specialBooking: boolean;
}) {
  const [description, setDescription] = useState(autoDescription);
  const lastAutoDescriptionRef = useRef(autoDescription);
  // An intentional clear must survive a refresh of the project's default.
  const [instructions, setInstructions] = useState<{ text: string; number?: string; reference?: string }>();
  // A customer/site change detaches the document. Strip its reference even
  // from an edited draft without discarding the operator's other notes.
  const technicianInstructions = instructions?.number && instructions.number !== documentNumber
    ? instructions.text.replaceAll(instructions.reference || instructions.number, '').replaceAll(instructions.number, '').trimStart()
    : instructions?.text ?? defaultInstructions;

  useEffect(() => {
    const previousAuto = lastAutoDescriptionRef.current;
    setDescription((current) => {
      const currentTrimmed = current.trim();
      const previousTrimmed = previousAuto.trim();
      if (!currentTrimmed || currentTrimmed === previousTrimmed) return autoDescription;
      if (previousAuto && current.startsWith(previousAuto)) {
        return `${autoDescription}${current.slice(previousAuto.length)}`;
      }
      return current;
    });
    lastAutoDescriptionRef.current = autoDescription;
  }, [autoDescription]);

  const fields = { customerFacingDescription: description.trim(), technicianInstructions: technicianInstructions.trim() };
  const workText = projectMode && projectSlots ? {
    customerFacingDescription: fields.customerFacingDescription || autoDescription,
    technicianInstructions: [
      autoDescription,
      `Planned Project capacity: ${projectSlots} slot${projectSlots === 1 ? '' : 's'}.`,
      fields.technicianInstructions,
    ].filter(Boolean).join('\n'),
  } : fields;
  const descriptionLimit = specialBooking ? 1500 : 500;
  const longDescription = workText.customerFacingDescription.length > descriptionLimit;
  const longInstructions = workText.technicianInstructions.length > 1500;
  useImperativeHandle(ref, () => ({ fields, workText, invalid: longDescription || longInstructions }));

  return <div className={styles.formGrid}>
    <label className={styles.fieldWide}>
      <span>Customer-facing work description</span>
      <textarea value={description} aria-invalid={longDescription} onChange={event => setDescription(event.target.value)}
        placeholder={projectMode ? 'Project scope for this scheduled visit…' : 'Example: Two standard services and one installation. BTU to be confirmed by technician on site.'} />
      {longDescription && <small role="alert">Shorten the description to {descriptionLimit} characters.</small>}
    </label>
    <label className={styles.fieldWide}>
      <span>Technician instructions</span>
      <textarea value={technicianInstructions} aria-invalid={longInstructions} onChange={event => setInstructions({
          text: event.target.value, number: documentNumber, reference: documentNumber ? defaultInstructions : undefined,
        })}
        placeholder="Access instructions, contact person, equipment location, diagnostic notes…" />
      {longInstructions && <small role="alert">Shorten the instructions by {workText.technicianInstructions.length - 1500} characters.</small>}
    </label>
  </div>;
}
