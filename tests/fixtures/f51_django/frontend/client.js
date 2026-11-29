export async function load() {
  await fetch("/blog/post/5/");
  await fetch("/blog/archive/");
  await fetch("/about/");
  await fetch("/blog/feed/rss/");
  await fetch("/Blog/archive/"); // near miss: case differs
}
