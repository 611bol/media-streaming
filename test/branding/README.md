# Test-only branding folder

`test/docker-compose.test.yml` mounts this folder into the test stack's Caddy in place of
the deployment's own `branding/`. So the tests never read a real church's logo.

The two SVG files are sample logos. They are not any real church's mark.

`test/stack.test.ts` also asks for this README through Caddy. It must get a 404,
because Caddy serves only the four logo file names from the folder.
