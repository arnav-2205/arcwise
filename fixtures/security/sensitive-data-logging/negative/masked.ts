export function check(token: string, password: string) {
  console.log(mask(token));
  console.log(typeof password, !!token, password.length);
}
