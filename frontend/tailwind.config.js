/** @type {import('tailwindcss').Config} */
export default {
    content: [
        "./index.html",
        "./src/**/*.{js,ts,jsx,tsx}",
    ],
    theme: {
        extend: {},
    },
    plugins: [
        // Hover only where there is a pointer to hover with: on a phone a tap would leave it on.
        ({ addVariant }) => addVariant('can-hover', '@media (hover: hover) and (pointer: fine) { &:hover }'),
    ],
}
