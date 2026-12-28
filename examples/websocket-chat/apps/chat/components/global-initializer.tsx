'use client';

import type { AnyEntity, Entity } from 'monorise/base';
import Monorise from 'monorise/react';
import { EntityConfig } from '#/monorise/entities';

Monorise.config({
  modals: {},
  entityConfig: EntityConfig as Record<Entity, AnyEntity>,
  entityBaseUrl: '/api/core/entity',
  mutualBaseUrl: '/api/core/mutual',
  tagBaseUrl: '/api/core/tag',
});

export default function GlobalInitializer() {
  return null;
}
