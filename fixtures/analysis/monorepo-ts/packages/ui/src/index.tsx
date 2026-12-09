import React from 'react';
import { slug } from '@acme/core';
export function Button({ label }: { label: string }) {
  return <button id={slug(label)}>{label}</button>;
}
