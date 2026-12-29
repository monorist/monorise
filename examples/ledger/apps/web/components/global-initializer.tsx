'use client';

import type { AnyEntity, Entity } from 'monorise/base';
import Monorise from 'monorise/react';
import { EntityConfig } from '#/monorise/config';

Monorise.config({
  modals: {},
  entityConfig: EntityConfig as Record<Entity, AnyEntity>,
});

const GlobalInitializer = () => {
  return null;
};

export default GlobalInitializer;
