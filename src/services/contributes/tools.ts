import * as fs from 'fs';
import * as path from 'path';
import { cssFileToDataUri, fileToDataUri, UNRESTRICTED } from '../common/dataUri';

/**
 * create contribute item of given file
 * @param file file to read
 * @param isStyle specifies the file is style or not
 * @param layer for a style: the name of the cascade layer to put the sheet in,
 * so that every unlayered rule of the page wins over it whatever its
 * specificity. Left out, the sheet is a plain `<link>`, as it always was.
 */
export function readContributeFile(file: string, isStyle: boolean, layer?: string): string {
    if (!fs.existsSync(file))
        {return "";}
    const cmt = `<!-- ${path.basename(file)} -->\n`;
    // A configured or contributed stylesheet is configuration, embedded in every mode.
    if (isStyle && layer)
        {return cmt + `<style>@import url("${cssFileToDataUri(file, UNRESTRICTED)}") layer(${layer});</style>`;}
    if (isStyle)
        {return cmt + `<link rel="stylesheet" type="text/css" href="${cssFileToDataUri(file, UNRESTRICTED)}"/>`;}
    return cmt + `<script type="text/javascript" src="${fileToDataUri(file)}"/></script>`;

}

/**
 * create contribute item by given content
 * @param content css styles or javascript content to create
 * @param isStyle specifies the content is style or not
 * @param comment comment to put beside the contribute item
 */
export function createContributeItem(content: string | Buffer, isStyle: boolean, comment: string): string {
    if (!content) {return "";}
    const b64 = content instanceof Buffer ?
        content.toString("base64") :
        Buffer.from(content as string).toString("base64");
    const cmt = comment ? `<!-- ${comment} -->\n` : "";
    if (isStyle) {
        return cmt + `<link rel="stylesheet" type="text/css" href="data:text/css;base64,${b64}"/>`
    } else {
        return cmt + `<script type="text/javascript" src="data:text/javascript;base64,${b64}"/></script>`
    }
}