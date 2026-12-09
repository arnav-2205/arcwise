async function notify(msg: string): Promise<void> {
  await Promise.resolve(msg);
}

export class Hook {
  fire() {
    notify('x');
  }
}
