import { useRef, useState } from 'react';
import { Dimensions } from 'react-native';

function calendarDay(date: Date) {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
}

type Draft = { day: Date | null; time: Date | null; value: Date | null };

export function useAndroidSnoozeInputs(initial: Date, date: Date | null, onChange: (value: Date | null) => void) {
  const { width, height } = Dimensions.get('screen');
  const tablet = Math.min(width, height) >= 600;
  const [opened] = useState(initial);
  const seed = tablet ? opened : initial;
  const draft = useRef<Draft>({ day: date && calendarDay(date), time: initial, value: date });

  function select(field: 'day' | 'time', value: Date | null) {
    const parts: Draft = tablet ? draft.current : { day: calendarDay(initial), time: initial, value: date };
    parts[field] = value;
    const { day, time } = parts;
    const next = day && time && new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), time.getHours(), time.getMinutes());
    if (!next || next.getTime() !== parts.value?.getTime()) {
      parts.value = next;
      onChange(next);
    }
  }

  return {
    day: { initialDate: calendarDay(seed).toISOString(), onDateSelected: (value: Date | null) => select('day', value) },
    time: { initialDate: seed.toISOString(), onDateSelected: (value: Date | null) => select('time', value) },
  };
}
