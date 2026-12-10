import { Button } from '@acme/ui';
import { readText } from '@acme/core/util';
import { helper } from '@/lib/helper';
import { Logger } from '@acme/core';
import axios from 'axios';
import './styles.css';
export const run = async () => {
  const l = new Logger();
  l.log(helper(readText('x')));
  await axios.get('/');
  const mod = await import('./lib/helper');
  return [Button, mod];
};
